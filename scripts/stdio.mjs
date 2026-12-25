// Accept both newline-delimited JSON and Content-Length frames. Keep byte offsets
// until an entire message has arrived so split UTF-8 characters survive intact.
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;

export function createMessageReader(onMessage, onDrop, limit = MAX_MESSAGE_BYTES) {
  let parts = [];
  let size = 0;
  let dropping = false;
  let bodyLength = null;
  let headerBytes = 0;
  let remaining = 0;

  function append(bytes, max) {
    if (dropping || !bytes.length) return;
    size += bytes.length;
    if (size > max) {
      parts = [];
      dropping = true;
      onDrop("Oversized message dropped");
    } else {
      parts.push(bytes);
    }
  }

  function take() {
    const text = dropping ? null : Buffer.concat(parts, size).toString("utf8");
    parts = [];
    size = 0;
    dropping = false;
    return text;
  }

  return function read(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining > 0) {
        const count = Math.min(remaining, chunk.length - offset);
        append(chunk.subarray(offset, offset + count), limit);
        remaining -= count;
        offset += count;
        if (!remaining) {
          const body = take();
          if (body !== null) onMessage(body);
        }
        continue;
      }

      const end = chunk.indexOf(10, offset);
      const next = end < 0 ? chunk.length : end + 1;
      if (bodyLength !== null) {
        headerBytes += next - offset;
        if (headerBytes > MAX_HEADER_BYTES) throw new Error("Oversized frame header");
      }
      append(chunk.subarray(offset, end < 0 ? next : end), limit);
      offset = next;
      if (end < 0) break;
      const line = take();
      if (line === null) continue;
      if (bodyLength !== null) {
        if (/^content-length:/i.test(line)) throw new Error("Duplicate Content-Length");
        if (!line.trim()) {
          remaining = bodyLength;
          bodyLength = null;
          if (remaining > limit) {
            dropping = true;
            onDrop("Oversized frame dropped");
          }
        }
      } else if (/^content-length:/i.test(line)) {
        const match = /^content-length:\s*(\d+)\s*$/i.exec(line);
        headerBytes = Buffer.byteLength(line) + 1;
        if (!match || !Number.isSafeInteger(Number(match[1])) || headerBytes > MAX_HEADER_BYTES) {
          throw new Error("Invalid Content-Length");
        }
        bodyLength = Number(match[1]);
      } else {
        onMessage(line);
      }
    }
  };
}

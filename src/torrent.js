// Minimal bencode decoder that records the byte span of the "info" dict,
// so we can compute the infohash without any dependencies.
const crypto = require('crypto');

function parseTorrent(buf) {
  let pos = 0;
  let infoStart = -1, infoEnd = -1;

  function readInt(end) {
    const s = buf.toString('latin1', pos, buf.indexOf(end, pos));
    pos = buf.indexOf(end, pos) + 1;
    return parseInt(s, 10);
  }
  function parse(depth, key) {
    if (pos >= buf.length) throw new Error('malformed torrent');
    const c = buf[pos];
    if (c === 0x69) { pos++; return readInt(0x65); }                 // i...e
    if (c === 0x6c) {                                                // l...e
      pos++; const a = [];
      while (buf[pos] !== 0x65) a.push(parse(depth + 1));
      pos++; return a;
    }
    if (c === 0x64) {                                                // d...e
      const start = pos; pos++; const o = {};
      while (buf[pos] !== 0x65) {
        const k = parse(depth + 1).toString('utf8');
        const isInfo = depth === 0 && k === 'info';
        if (isInfo) infoStart = pos;
        o[k] = parse(depth + 1, k);
        if (isInfo) infoEnd = pos;
      }
      pos++; return o;
    }
    const len = readInt(0x3a);                                       // len:bytes
    const b = buf.subarray(pos, pos + len); pos += len; return b;
  }

  const root = parse(0);
  if (infoStart < 0) throw new Error('not a torrent');
  const infoHash = crypto.createHash('sha1').update(buf.subarray(infoStart, infoEnd)).digest('hex'); // NOSONAR: BitTorrent defines the infohash as SHA-1
  const str = (b) => (b ? b.toString('utf8') : undefined);
  const announce = str(root.announce);
  const announceList = (root['announce-list'] || []).flat().map(str);
  const files = root.info.files
    ? root.info.files.map((f, i) => ({ idx: i, path: f.path.map(str).join('/'), length: f.length }))
    : [{ idx: 0, path: str(root.info.name), length: root.info.length }];
  return { infoHash, name: str(root.info.name), pieceLength: root.info['piece length'], announce, announceList, files };
}

module.exports = { parseTorrent };

// Chunked file transfer over PeerJS DataChannels with backpressure and speed tracking.
const Transfer = (() => {
  const C = window.CONFIG;
  const outgoing = {};   // fid -> { cancelled }
  const incoming = {};   // fid -> { meta, parts, got, lt, lb, speed }

  // Wait until the DataChannel send buffer has room.
  const drain = conn => new Promise(res => {
    const dc = conn.dataChannel;
    if (!dc || dc.bufferedAmount < C.BUFFER_HIGH) return res();
    dc.bufferedAmountLowThreshold = C.BUFFER_LOW;
    let done = false;
    const f = () => { if (done) return; done = true; dc.removeEventListener('bufferedamountlow', f); res(); };
    dc.addEventListener('bufferedamountlow', f);
    setTimeout(f, 1500); // safety net so a dead channel never hangs the queue
  });

  // Ordered, backpressured send: every message to a connection goes through its own promise chain.
  const queue = (conn, msg) => {
    conn._q = (conn._q || Promise.resolve()).then(async () => {
      if (!conn.open) return;
      await drain(conn);
      try { conn.send(msg); } catch (e) { /* connection closed mid-send */ }
    });
    return conn._q;
  };

  // Slice a File/Blob into chunks and push to all target connections.
  async function send(file, conns, fid, onProgress) {
    const st = { cancelled: false };
    outgoing[fid] = st;
    const size = file.size;
    let sent = 0, lt = performance.now(), lb = 0, speed = 0;
    for (let off = 0, i = 0; off < size; off += C.CHUNK_SIZE, i++) {
      if (st.cancelled) break;
      const buf = await file.slice(off, off + C.CHUNK_SIZE).arrayBuffer();
      await Promise.all(conns.map(c => queue(c, { t: 'fc', fid, i, d: buf })));
      sent += buf.byteLength;
      const now = performance.now();
      if (now - lt > 400) { speed = (sent - lb) / ((now - lt) / 1000); lt = now; lb = sent; }
      if (onProgress) onProgress(sent, size, speed);
    }
    delete outgoing[fid];
    if (onProgress && !st.cancelled) onProgress(size, size, speed);
    return !st.cancelled;
  }

  const cancel = fid => { if (outgoing[fid]) outgoing[fid].cancelled = true; };

  const start = meta => {
    incoming[meta.fid] = { meta, parts: [], got: 0, lt: performance.now(), lb: 0, speed: 0 };
  };

  function chunk(fid, d, onProgress) {
    const r = incoming[fid];
    if (!r) return;
    r.parts.push(new Blob([d])); // Blobs let the browser spill large data to disk
    r.got += d.byteLength;
    const now = performance.now();
    if (now - r.lt > 400) { r.speed = (r.got - r.lb) / ((now - r.lt) / 1000); r.lt = now; r.lb = r.got; }
    if (onProgress) onProgress(r.got, r.meta.size, r.speed);
  }

  const finish = fid => {
    const r = incoming[fid];
    if (!r) return null;
    delete incoming[fid];
    return new Blob(r.parts, { type: r.meta.mime });
  };

  const abort = fid => { delete incoming[fid]; cancel(fid); };

  return { queue, send, cancel, start, chunk, finish, abort };
})();

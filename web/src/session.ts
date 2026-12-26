import { Peer, DataConnection } from 'peerjs';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const CHUNK = 64 * 1024, WINDOW = 8 * 1024 * 1024;
export type Item = { id: number; name: string; size: number; type: string; done: number; status: string; url?: string; blob?: Blob; file?: File };
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
// Codes starting with 2 mean Wi-Fi only, so the receiver follows the sender's choice
export const newCode = (local: boolean) => { const c = random(); return (local ? '2' : c[0] === '2' ? '3' : c[0]) + c.slice(1); };

async function sink(type: string) {
  try { // disk-backed where the browser supports it
    const dir = await navigator.storage.getDirectory(), key = 'beam-' + crypto.randomUUID();
    const handle = await dir.getFileHandle(key, { create: true });
    const w = await handle.createWritable();
    return { write: (b: ArrayBuffer) => w.write(b), finish: async () => { await w.close(); return new Blob([await handle.getFile()], { type }); }, abort: () => w.abort().then(() => dir.removeEntry(key)) };
  } catch { // memory fallback
    let parts: ArrayBuffer[] = [];
    return { write: async (b: ArrayBuffer) => { parts.push(b); }, finish: async () => new Blob(parts, { type }), abort: async () => { parts = []; } };
  }
}

export class Session {
  items: Item[] = []; status = 'Waiting for the other device'; route = ''; peer = ''; open = false; busy = false; pending = false; speed = 0; failed = false;
  private server: Peer; private pc?: RTCPeerConnection; private dc?: RTCDataChannel;
  private cancelled = false; private sent = 0; private acked = 0; private mark = { t: 0, n: 0 };
  private out?: Awaited<ReturnType<typeof sink>>; private cur?: Item; private hash = sha256.create(); private unacked = 0;

  constructor(private host: boolean, code: string, private changed: () => void) {
    const id = 'beamfile-' + code;
    const local = code[0] === '2';
    const options = local ? { config: { iceServers: [] } } : {}; // no STUN or relay
    const peer = (this.server = host ? new Peer(id, options) : new Peer(options));
    let taken = false, registered = false;
    const resume = (fresh: boolean) => {
      if (!host || taken || !registered || peer.destroyed || document.hidden) return;
      if (fresh && !peer.disconnected) peer.disconnect(); // the old socket may be silently dead
      if (!peer.disconnected) return;
      peer.reconnect();
      this.status = 'Waiting for the other device. Same code'; this.changed();
    };
    const shown = () => resume(true);
    document.addEventListener('visibilitychange', shown);
    const timer = setInterval(() => resume(false), 3000);
    this.cleanup = () => { clearInterval(timer); document.removeEventListener('visibilitychange', shown); };
    peer.on('open', () => { registered = true; });
    const use = (c: DataConnection) => {
      if (taken) return void c.close(); // one receiver per code
      taken = true;
      c.on('close', () => { if (!this.open) taken = false; });
      c.on('error', () => { if (!this.open) taken = false; });
      setTimeout(() => {
        if (this.open) return;
        c.close(); taken = false;
        const why = local ? 'Could not connect over Wi-Fi. Use the same network, or send over internet' : 'Could not connect. Try another network';
        if (host) { this.status = why; this.changed(); } else this.fail(why);
      }, 20_000);
      c.on('open', () => {
        const pc = (this.pc = c.peerConnection);
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed') this.fail('Connection failed. Try another network');
          else if (pc.connectionState === 'disconnected') { this.status = 'Connection interrupted'; this.changed(); }
          else if (pc.connectionState === 'connected') { this.status = 'Connected'; this.findRoute(); }
        };
        this.wire(c.dataChannel);
        this.findRoute();
      });
    };
    if (host) {
      peer.on('connection', use);
      setTimeout(() => { if (!this.open && !taken) { peer.destroy(); this.fail('Code expired'); } }, 10 * 60_000);
    } else peer.on('open', () => use(peer.connect(id, { serialization: 'raw', reliable: true })));
    peer.on('error', e => {
      const temporary = ['network', 'socket-error', 'socket-closed', 'server-error', 'unavailable-id'].includes(e.type);
      if (host && registered && temporary) { if (!this.open) { this.status = 'Reconnecting. Your code stays the same'; this.changed(); } return; }
      if (!this.open) this.fail('Could not pair (' + e.type + '). Check the code or try again');
    });
  }
  private cleanup = () => {};
  close() { this.cleanup(); this.server.destroy(); }
  private fail(why: string) { this.failed = true; this.status = why; this.open = this.busy = this.pending = false; this.changed(); }
  private wire(dc: RTCDataChannel) {
    this.dc = dc; dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = 1024 * 1024;
    let q = Promise.resolve();
    dc.onmessage = e => { q = q.then(() => this.receive(e.data)).catch(x => { this.cancel(); this.status = 'Could not save (storage may be full): ' + x; this.changed(); }); };
    const ready = () => { this.failed = false; this.open = true; this.status = 'Connected'; this.server.disconnect(); if (this.host) this.offer(); this.changed(); };
    if (dc.readyState === 'open') ready(); else dc.onopen = ready;
    dc.onclose = () => this.fail('Disconnected. Unfinished files are incomplete');
  }
  private async findRoute() {
    const s: any = await this.pc!.getStats();
    let pair: any;
    s.forEach((r: any) => { if (r.type === 'transport') pair = s.get(r.selectedCandidatePairId) ?? pair; else if (r.type === 'candidate-pair' && r.selected) pair = r; });
    const a = pair && s.get(pair.localCandidateId)?.candidateType, b = pair && s.get(pair.remoteCandidateId)?.candidateType;
    this.route = !a || !b ? '' : a === 'relay' || b === 'relay' ? 'Relayed through TURN' : a === 'host' && b === 'host' ? 'Direct, local network' : 'Direct';
    this.changed();
  }
  private say(m: object) { if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(m)); }
  private tick(n: number) {
    const t = performance.now(), dt = t - this.mark.t;
    this.mark.n += n;
    if (dt > 500) { this.speed = (this.mark.n / dt) * 1000; this.mark = { t, n: 0 }; this.changed(); }
  }
  add(files: File[]) {
    for (const f of files) this.items.push({ id: this.items.length, name: f.name, size: f.size, type: f.type, done: 0, status: 'Ready', file: f });
    if (this.open && !this.busy) this.offer();
    this.changed();
  }
  offer() { // also used for retry: unfinished files restart from the beginning
    const list = this.items.filter(i => i.status !== 'Verified');
    if (!list.length) return;
    this.busy = true; this.cancelled = false;
    list.forEach(i => { i.done = 0; i.status = 'Waiting for approval'; });
    const ua = navigator.userAgent, from = ['iPhone', 'iPad', 'Android', 'Windows', 'Mac'].find(d => ua.includes(d)) ?? 'Another device';
    this.say({ t: 'offer', from, files: list.map(({ id, name, size, type }) => ({ id, name, size, type })) });
    this.changed();
  }
  answer(ok: boolean) {
    this.pending = false; this.busy = ok; this.cancelled = false;
    this.items.forEach(i => { if (i.status === 'Offered') i.status = ok ? 'Queued' : 'Rejected'; });
    this.say({ t: ok ? 'accept' : 'reject' }); this.changed();
  }
  cancel() { this.say({ t: 'cancel' }); this.stop(); }
  private stop() {
    this.cancelled = true; this.busy = this.pending = false;
    this.out?.abort().catch(() => {}); this.out = undefined;
    this.items.forEach(i => { if (i.status !== 'Verified') i.status = 'Cancelled'; });
    this.changed();
  }
  private async pump() {
    const dc = this.dc!, size = Math.min(CHUNK, this.pc!.sctp?.maxMessageSize || CHUNK);
    const lock = await (navigator as any).wakeLock?.request('screen').catch(() => null);
    this.sent = this.acked = 0;
    for (const i of this.items.filter(i => i.status === 'Waiting for approval')) {
      const hash = sha256.create();
      i.status = 'Sending'; this.say({ t: 'start', id: i.id });
      for (let at = 0; at < i.size; at += size) {
        const buf = await i.file!.slice(at, at + size).arrayBuffer();
        while (!this.cancelled && dc.readyState === 'open' && (dc.bufferedAmount > WINDOW || this.sent - this.acked > WINDOW))
          await new Promise(r => setTimeout(r, 20));
        if (this.cancelled || dc.readyState !== 'open') return lock?.release();
        hash.update(new Uint8Array(buf)); dc.send(buf);
        this.sent += buf.byteLength; i.done += buf.byteLength; this.tick(buf.byteLength);
      }
      if (this.cancelled) break;
      i.status = 'Verifying'; this.say({ t: 'end', hash: bytesToHex(hash.digest()) });
    }
    lock?.release(); this.changed();
  }
  private async receive(data: string | ArrayBuffer) {
    if (typeof data !== 'string') {
      if (!this.out || !this.cur) return; // late chunks after a cancel
      await this.out.write(data);
      if (!this.cur) return;
      this.hash.update(new Uint8Array(data));
      this.cur.done += data.byteLength; this.unacked += data.byteLength; this.tick(data.byteLength);
      if (this.unacked >= 1024 * 1024) { this.say({ t: 'ack', n: this.unacked }); this.unacked = 0; }
      return;
    }
    const m = JSON.parse(data);
    if (m.t === 'offer') {
      this.peer = m.from; this.pending = true;
      for (const f of m.files) {
        const old = this.items.find(i => i.id === f.id);
        let name: string = f.name;
        for (let n = 2; this.items.some(i => i !== old && i.name === name); n++) name = f.name.replace(/(\.[^.]*)?$/, (x: string) => ` (${n})${x}`);
        const item = { ...f, name, done: 0, status: 'Offered' };
        if (old) Object.assign(old, item); else this.items.push(item);
      }
    } else if (m.t === 'accept') void this.pump().catch(x => { this.cancel(); this.status = 'Could not read file: ' + x; });
    else if (m.t === 'reject') { this.busy = false; this.items.forEach(i => { if (i.status !== 'Verified') i.status = 'Rejected'; }); }
    else if (m.t === 'cancel') this.stop();
    else if (m.t === 'ack') this.acked += m.n;
    else if (m.t === 'start' && this.busy) {
      this.cur = this.items.find(i => i.id === m.id)!;
      this.out = await sink(this.cur.type); this.hash = sha256.create(); this.unacked = 0; this.cur.status = 'Receiving';
    } else if (m.t === 'end' && this.out && this.cur) {
      const blob = await this.out.finish();
      const ok = blob.size === this.cur.size && bytesToHex(this.hash.digest()) === m.hash;
      this.cur.status = ok ? 'Verified' : 'Failed check';
      if (ok) { this.cur.blob = blob; this.cur.url = URL.createObjectURL(blob); }
      this.say({ t: 'result', id: this.cur.id, ok }); this.out = undefined;
      if (!this.items.some(i => i.status === 'Queued')) this.busy = false;
    } else if (m.t === 'result') {
      const i = this.items.find(i => i.id === m.id);
      if (i) i.status = m.ok ? 'Verified' : 'Failed check';
      if (!this.items.some(i => ['Waiting for approval', 'Sending', 'Verifying'].includes(i.status))) this.busy = false;
    }
    this.changed();
  }
}

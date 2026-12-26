import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const SIGNAL = import.meta.env.VITE_SIGNAL_URL ?? 'ws://localhost:8787';
const CHUNK = 64 * 1024, WINDOW = 8 * 1024 * 1024;
export type Item = { id: number; name: string; size: number; type: string; done: number; status: string; url?: string; blob?: Blob; file?: File };
export const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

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
  items: Item[] = []; status = 'Waiting for the other device'; route = ''; peer = ''; open = false; busy = false; pending = false; speed = 0;
  private ws: WebSocket; private pc?: RTCPeerConnection; private dc?: RTCDataChannel;
  private cancelled = false; private sent = 0; private acked = 0; private mark = { t: 0, n: 0 };
  private out?: Awaited<ReturnType<typeof sink>>; private cur?: Item; private hash = sha256.create(); private unacked = 0;

  constructor(private host: boolean, code: string, private changed: () => void) {
    this.ws = new WebSocket(`${SIGNAL}/?code=${code}&role=${host ? 'host' : 'join'}`);
    let q = Promise.resolve();
    this.ws.onmessage = e => { q = q.then(() => this.signal(JSON.parse(e.data))).catch(x => this.fail(String(x))); };
    this.ws.onclose = e => { if (!this.open) this.fail(e.code === 4001 ? 'Code expired' : 'Could not pair. The code may be wrong, expired or used, or the server is unreachable'); };
  }
  private fail(why: string) { this.status = why; this.open = this.busy = this.pending = false; this.changed(); }
  private async signal(m: any) {
    if (m.type === 'ready') {
      const pc = (this.pc = new RTCPeerConnection({ iceServers: m.iceServers }));
      pc.onicecandidate = e => e.candidate && this.ws.send(JSON.stringify({ type: 'ice', c: e.candidate }));
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.fail('Connection failed. This network may need a TURN relay');
        else if (pc.connectionState === 'disconnected') { this.status = 'Connection interrupted'; this.changed(); }
        else if (pc.connectionState === 'connected') { this.status = 'Connected'; this.findRoute(); }
      };
      pc.ondatachannel = e => this.wire(e.channel);
      if (this.host) {
        this.wire(pc.createDataChannel('files'));
        await pc.setLocalDescription();
        this.ws.send(JSON.stringify({ type: 'offer', d: pc.localDescription }));
      }
    } else if (m.type === 'ice') await this.pc!.addIceCandidate(m.c);
    else {
      await this.pc!.setRemoteDescription(m.d);
      if (m.type === 'offer') {
        await this.pc!.setLocalDescription();
        this.ws.send(JSON.stringify({ type: 'answer', d: this.pc!.localDescription }));
      }
    }
  }
  private wire(dc: RTCDataChannel) {
    this.dc = dc; dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = 1024 * 1024;
    let q = Promise.resolve();
    dc.onmessage = e => { q = q.then(() => this.receive(e.data)).catch(x => { this.cancel(); this.status = 'Could not save (storage may be full): ' + x; this.changed(); }); };
    dc.onopen = () => { this.open = true; this.status = 'Connected'; this.ws.close(); if (this.host) this.offer(); this.changed(); };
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

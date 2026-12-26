import { DurableObject } from 'cloudflare:workers';
interface Env { ROOM: DurableObjectNamespace<Room>; ALLOWED_ORIGIN?: string; TURN_URL?: string; TURN_SECRET?: string }
const TTL = 10 * 60_000;

export default {
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url), code = url.searchParams.get('code') ?? '', role = url.searchParams.get('role');
    if (req.headers.get('Upgrade') !== 'websocket' || !/^[A-HJ-NP-Z2-9]{8}$/.test(code) || !['host', 'join'].includes(role!))
      return new Response('Bad request', { status: 400 });
    if (env.ALLOWED_ORIGIN && req.headers.get('Origin') !== env.ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
    const ip = req.headers.get('CF-Connecting-IP') ?? 'local';
    if (!(await env.ROOM.get(env.ROOM.idFromName('rl:' + ip)).allow())) return new Response('Slow down', { status: 429 });
    return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
  },
};

export class Room extends DurableObject<Env> {
  async allow() {
    const now = Date.now();
    let r = (await this.ctx.storage.get<{ n: number; t: number }>('rl')) ?? { n: 0, t: now };
    if (now - r.t > 60_000) r = { n: 0, t: now };
    r.n++;
    await this.ctx.storage.put('rl', r);
    return r.n <= 20;
  }
  async fetch(req: Request) {
    const role = new URL(req.url).searchParams.get('role')!;
    const hosts = this.ctx.getWebSockets('host').length, joins = this.ctx.getWebSockets('join').length;
    const paired = await this.ctx.storage.get('paired');
    if (role === 'host' ? hosts || joins || paired : !hosts || joins || paired) return new Response('Unavailable', { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    if (role === 'host') await this.ctx.storage.setAlarm(Date.now() + TTL);
    else {
      await this.ctx.storage.put('paired', true); // a code works once
      const msg = JSON.stringify({ type: 'ready', iceServers: await this.ice() });
      for (const s of this.ctx.getWebSockets()) s.send(msg);
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  async ice() {
    const list: object[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    const { TURN_URL, TURN_SECRET } = this.env;
    if (TURN_URL && TURN_SECRET) { // coturn "use-auth-secret" temporary credentials
      const username = String(Math.floor(Date.now() / 1000) + 6 * 3600);
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(TURN_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
      const sig = await crypto.subtle.sign('HMAC', key, enc.encode(username));
      list.push({ urls: TURN_URL.split(','), username, credential: btoa(String.fromCharCode(...new Uint8Array(sig))) });
    }
    return list;
  }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== 'string' || data.length > 16_384) return ws.close(1009, 'Invalid');
    try { if (!['offer', 'answer', 'ice'].includes(JSON.parse(data).type)) throw 0; } catch { return ws.close(1008, 'Invalid'); }
    for (const s of this.ctx.getWebSockets()) if (s !== ws) s.send(data);
  }
  webSocketClose() {}
  async alarm() {
    for (const s of this.ctx.getWebSockets()) s.close(4001, 'Expired');
    await this.ctx.storage.deleteAll();
  }
}

import { useEffect, useReducer, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import QRCode from 'qrcode';
import QrScanner from 'qr-scanner';
import { Session, Item, newCode, VERSION } from './session';
import './style.css';

const fmt = (n: number) => n < 1e6 ? `${(n / 1e3).toFixed(1)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`;

function Scanner({ found }: { found: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const s = new QrScanner(video.current!, r => { const c = r.data.split('#')[1]; if (c) { s.stop(); found(c); } }, { returnDetailedScanResult: true });
    s.start().catch(() => setError('Camera unavailable or blocked. Type the code instead.'));
    return () => s.destroy();
  }, []);
  return <><video ref={video} playsInline />{error && <p>{error}</p>}</>;
}

// Reads dropped files and folders, including subfolders
async function dropped(data: DataTransfer): Promise<File[]> {
  const out: File[] = [];
  const walk = async (entry: any): Promise<void> => {
    if (entry.isFile) return void out.push(await new Promise<File>((ok, no) => entry.file(ok, no)));
    const reader = entry.createReader();
    for (;;) { // the browser returns a folder's contents in batches
      const batch = await new Promise<any[]>((ok, no) => reader.readEntries(ok, no));
      if (!batch.length) return;
      for (const child of batch) await walk(child);
    }
  };
  const entries = [...data.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean); // must be read before any await
  if (!entries.length) return [...data.files];
  for (const entry of entries) await walk(entry);
  return out;
}

function App() {
  const [, render] = useReducer(x => x + 1, 0);
  const [mode, setMode] = useState<'home' | 'send' | 'receive'>('home');
  const [session, setSession] = useState<Session>();
  const [files, setFiles] = useState<File[]>([]);
  const [code, setCode] = useState('');
  const [qr, setQr] = useState('');
  const [scan, setScan] = useState(false);

  const join = (raw: string) => {
    const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) return;
    setMode('receive'); setScan(false); setCode(c); setSession(new Session(false, c, render));
  };
  const host = (list: File[]) => {
    setQr('');
    const c = newCode(), s = new Session(true, c, render);
    s.add(list); setSession(s); setCode(c);
    QRCode.toDataURL(`${location.origin}${location.pathname}#${c}`, { margin: 2, width: 240 }).then(setQr);
  };
  useEffect(() => { const c = location.hash.slice(1); if (c) { history.replaceState(null, '', location.pathname); join(c); } }, []);
  const pick = (list: FileList | File[] | null) => { const f = [...(list ?? [])]; if (session) session.add(f); else setFiles(old => [...old, ...f]); };

  const row = (i: Item) => {
    const s = session!, left = s.speed ? Math.ceil((i.size - i.done) / s.speed) : 0;
    return <li key={i.id}>
      <b>{i.name}</b>
      <small>{i.type || 'Unknown type'}, {fmt(i.size)}. {i.status}{['Sending', 'Receiving'].includes(i.status) && `, ${(s.speed / 1e6).toFixed(1)} MB/s, ${left}s left`}</small>
      <progress value={i.status === 'Verified' ? 1 : i.done} max={i.status === 'Verified' ? 1 : i.size || 1} />
      {i.url && <a href={i.url} download={i.name}>Download</a>}
    </li>;
  };
  const [over, setOver] = useState(false);
  const [copied, setCopied] = useState('');
  useEffect(() => { // drop anywhere on the page, so a near miss never opens the file in the browser
    const drag = (e: DragEvent) => { e.preventDefault(); setOver(e.type === 'dragover' || (e.type === 'dragleave' && !!e.relatedTarget)); };
    const drop = (e: DragEvent) => { drag(e); if (mode === 'send' && (!session || session.open)) void dropped(e.dataTransfer!).then(pick).catch(() => alert('Could not read that folder. Use Choose a folder instead')); };
    addEventListener('dragover', drag); addEventListener('dragleave', drag); addEventListener('drop', drop);
    return () => { removeEventListener('dragover', drag); removeEventListener('dragleave', drag); removeEventListener('drop', drop); };
  });
  const picker = <><label className="drop" style={{ padding: '3rem 1rem', textAlign: 'center', background: over ? '#8883' : undefined }}>
    {over ? 'Drop to add' : 'Drag files or folders here, or click to choose files'}<input type="file" multiple onChange={e => { pick(e.target.files); e.target.value = ''; }} />
  </label>
  <label className="drop">Choose a folder<input type="file" multiple {...{ webkitdirectory: '' }} onChange={e => { pick(e.target.files); e.target.value = ''; }} /></label></>;
  const items = session?.items ?? [];
  const unsent = items.filter(i => i.status !== 'Verified');
  const canRetry = session?.failed && (mode === 'send' ? unsent.length > 0 : !items.some(i => i.url));
  const retry = () => {
    session!.close();
    if (mode === 'send') host(unsent.map(i => i.file!)); else join(code);
  };
  const saveAll = async () => {
    const got = items.filter(i => i.url);
    const shared = got.map(i => new File([i.blob!], i.name, { type: i.type }));
    const apple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (apple && navigator.canShare?.({ files: shared })) return navigator.share({ files: shared }).catch(() => {});
    for (const i of got) {
      Object.assign(document.createElement('a'), { href: i.url, download: i.name }).click();
      await new Promise(r => setTimeout(r, 400));
    }
  };
  const total = items.reduce((n, i) => n + i.size, 0), done = items.reduce((n, i) => n + i.done, 0);

  return <main>
    <h1>⇄ Beam <small>version {VERSION}</small></h1>
    {mode === 'home' && <>
      <p>Send files straight from one browser to another. Keep both screens open until the transfer finishes.</p>
      <button onClick={() => setMode('send')}>Send files</button>
      <button onClick={() => setMode('receive')}>Receive files</button>
    </>}
    {mode === 'send' && !session && <>
      {picker}
      {files.length > 0 && <p>{files.length} files selected, {fmt(files.reduce((n, f) => n + f.size, 0))}</p>}
      <ul>{files.map((f, n) => <li key={n} style={{ display: 'flex', gap: '.6rem', alignItems: 'center' }}>
        <span style={{ flex: 1, minWidth: 0 }}><b>{f.name}</b><small>{fmt(f.size)}</small></span>
        <button style={{ width: 'auto' }} aria-label={`Remove ${f.name}`} onClick={() => setFiles(old => old.filter((_, i) => i !== n))}>✕</button>
      </li>)}</ul>
      <button disabled={!files.length} onClick={() => host(files)}>Create code</button>
    </>}
    {mode === 'receive' && !session && <>
      <input aria-label="Pairing code" placeholder="8-character code" maxLength={9} autoCapitalize="characters" value={code} onChange={e => setCode(e.target.value)} />
      <button onClick={() => join(code)}>Connect</button>
      <button onClick={() => setScan(!scan)}>{scan ? 'Stop camera' : 'Scan QR code'}</button>
      {scan && <Scanner found={join} />}
    </>}
    {session && <>
      <p role="status">{session.status}{session.route && `. ${session.route}`}{session.peer && `. From ${session.peer}`}</p>
      {canRetry && <button onClick={retry}>Try again</button>}
      {mode === 'send' && !session.open && !session.failed && <div className="pair">{qr && <img src={qr} alt="Pairing QR code" />}<strong>{code}</strong><button onClick={() => navigator.clipboard.writeText(code).then(() => setCopied(code), () => alert('Could not copy. Press and hold the code to copy it'))}>{copied === code ? 'Copied' : 'Copy code'}</button><small>Works once and expires in 10 minutes. Share it only with the receiver.</small></div>}
      {mode === 'send' && session.open && picker}
      {session.pending && <><button onClick={() => session.answer(true)}>Accept</button><button onClick={() => session.answer(false)}>Reject</button></>}
      {items.length > 0 && <><p>Total: {fmt(done)} of {fmt(total)}</p><progress value={done} max={total || 1} /></>}
      {mode === 'receive' && !session.busy && items.some(i => i.url) && <button onClick={saveAll}>Save all ({items.filter(i => i.url).length})</button>}
      <ul>{items.map(row)}</ul>
      {session.busy && !session.pending && <button onClick={() => session.cancel()}>Cancel transfer</button>}
      {mode === 'send' && session.open && !session.busy && items.some(i => i.status !== 'Verified') && <button onClick={() => session.offer()}>Retry</button>}
    </>}
    {mode !== 'home' && <button onClick={() => location.reload()}>Start over</button>}
  </main>;
}
createRoot(document.getElementById('root')!).render(<App />);

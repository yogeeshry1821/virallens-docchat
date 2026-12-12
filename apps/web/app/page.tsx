'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, BookOpenText, Check, ChevronDown, CircleAlert, FileText, LoaderCircle, LogOut, Menu, MessageSquare, Plus, RefreshCw, Send, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';

type Citation = { chunkId: string; document: string; page: number; excerpt: string };
type Doc = { id: string; name: string; created_at: string; status: 'queued' | 'processing' | 'ready' | 'failed' | null; error: string | null; last_error: string | null; page_count: number | null; ready: number; processing: number };
type Message = { id: string; role: 'user' | 'assistant'; body: string; citations: Citation[]; attachment_name?: string | null };
type Chat = { id: string; title: string; created_at: string; updated_at: string };
type ChatDocument = { id: string; name: string; supplementToDocumentId: string | null };

async function api<T>(path: string, init?: RequestInit, activity = true): Promise<T> {
  const headers = new Headers(init?.headers);
  if (activity && !path.startsWith('/auth/')) headers.set('x-session-activity', '1');
  if (path === '/auth/activity') headers.set('x-session-activity', '1');
  const response = await fetch(`/api${path}`, { credentials: 'same-origin', ...init, headers });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/auth/login' && path !== '/auth/signup') {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('auth-expired'));
    throw new Error('');
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}

const starterQuestions = ['Summarize my documents', 'What can you help me with?', 'Help me write something'];
const MAX_PDF_BYTES = 25 * 1024 * 1024;

export default function Home() {
  const [user, setUser] = useState<{ email: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [authMode, setAuthMode] = useState<'signup' | 'login'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [docs, setDocs] = useState<Doc[]>([]);
  const [chatDocumentIds, setChatDocumentIds] = useState<string[]>([]);
  const [chatDocuments, setChatDocuments] = useState<ChatDocument[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const activeChatRef = useRef<string | null>(null);
  const newChatRef = useRef(false);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [attachedFile, setAttachedFile] = useState<{ id: string | null; name: string } | null>(null);
  const [focusedDocumentId, setFocusedDocumentId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const replaceId = useRef<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async (activity = true) => {
    const [newDocs, newChats] = await Promise.all([api<Doc[]>('/documents', undefined, activity), api<Chat[]>('/chats', undefined, activity)]);
    setDocs(newDocs); setChats(newChats);
    const selected = newChatRef.current ? null : newChats.find(chat => chat.id === activeChatRef.current)?.id || newChats[0]?.id || null;
    activeChatRef.current = selected; setActiveChatId(selected);
    const [nextMessages, linkedDocs] = selected ? await Promise.all([
      api<Message[]>(`/chats/${selected}/messages`, undefined, activity),
      api<ChatDocument[]>(`/chats/${selected}/documents`, undefined, activity)
    ]) : [[], []];
    if (activeChatRef.current === selected && !newChatRef.current) { setMessages(nextMessages); setChatDocumentIds(linkedDocs.map(doc => doc.id)); setChatDocuments(linkedDocs); }
    if (!selected) { setChatDocumentIds([]); setChatDocuments([]); }
  }, []);

  async function selectChat(id: string) {
    if (busy) return;
    newChatRef.current = false; activeChatRef.current = id; setActiveChatId(id);
    setStagedFile(null); setAttachedFile(null); setFocusedDocumentId(null); replaceId.current = null;
    setSourceOpen(null); setMenuOpen(false); setError('');
    try {
      const [nextMessages, linkedDocs] = await Promise.all([
        api<Message[]>(`/chats/${id}/messages`),
        api<ChatDocument[]>(`/chats/${id}/documents`)
      ]);
      if (activeChatRef.current === id) { setMessages(nextMessages); setChatDocumentIds(linkedDocs.map(doc => doc.id)); setChatDocuments(linkedDocs); }
    }
    catch (err) { setError((err as Error).message); }
  }

  function newChat() {
    if (busy) return;
    newChatRef.current = true; activeChatRef.current = null; setActiveChatId(null);
    setStagedFile(null); setAttachedFile(null); setFocusedDocumentId(null); replaceId.current = null;
    setMessages([]); setChatDocumentIds([]); setChatDocuments([]); setQuestion(''); setSourceOpen(null); setMenuOpen(false); setError('');
  }

  async function deleteChat(chat: Chat) {
    if (busy || !window.confirm(`Delete chat “${chat.title}”?`)) return;
    try {
      await api(`/chats/${chat.id}`, { method: 'DELETE' });
      if (activeChatRef.current === chat.id) activeChatRef.current = null;
      newChatRef.current = false;
      await refresh();
    } catch (err) { setError((err as Error).message); }
  }

  useEffect(() => {
    api<{ email: string }>('/auth/me', undefined, false).then(async current => { setUser(current); await refresh(false); })
      .catch(() => {}).finally(() => setLoading(false));
  }, [refresh]);

  useEffect(() => {
    const expire = () => {
      setUser(null); setDocs([]); setChats([]); setMessages([]); setChatDocumentIds([]); setChatDocuments([]);
      setStagedFile(null); setAttachedFile(null); setFocusedDocumentId(null); setQuestion(''); setBusy(false); setError(''); setAuthMode('login');
      activeChatRef.current = null; setActiveChatId(null);
    };
    window.addEventListener('auth-expired', expire);
    return () => window.removeEventListener('auth-expired', expire);
  }, []);

  useEffect(() => {
    if (!user || !docs.some(d => d.processing)) return;
    const timer = setInterval(() => { void refresh(false).catch(() => {}); }, 2500);
    return () => clearInterval(timer);
  }, [user, docs, refresh]);

  useEffect(() => {
    if (!user) return;
    let lastActivity = 0;
    const recordActivity = () => {
      const now = Date.now();
      if (now - lastActivity < 60_000) return;
      lastActivity = now;
      void api('/auth/activity', { method: 'POST' }).catch(() => {});
    };
    const checkSession = () => { void api('/auth/me', undefined, false).catch(() => {}); };
    window.addEventListener('pointerdown', recordActivity);
    window.addEventListener('keydown', recordActivity);
    window.addEventListener('scroll', recordActivity);
    const timer = setInterval(checkSession, 30_000);
    return () => {
      window.removeEventListener('pointerdown', recordActivity);
      window.removeEventListener('keydown', recordActivity);
      window.removeEventListener('scroll', recordActivity);
      clearInterval(timer);
    };
  }, [user]);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault(); setError(''); setBusy(true);
    try {
      const current = await api<{ email: string }>(`/auth/${authMode}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password })
      });
      setUser(current); setPassword(''); await refresh();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }

  function onFile(file?: File) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') || (file.type && file.type !== 'application/pdf')) {
      setStagedFile(null); setAttachedFile(null); setError('Only PDF files are supported.');
      if (fileInput.current) fileInput.current.value = '';
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      setStagedFile(null); setAttachedFile(null);
      setError('This PDF is larger than 25 MiB. Choose a smaller file.');
      if (fileInput.current) fileInput.current.value = '';
      return;
    }
    setError(''); setStagedFile(file); setAttachedFile({ id: null, name: file.name });
    setFocusedDocumentId(null);
    setUploadProgress(0);
    if (fileInput.current) fileInput.current.value = '';
  }

  function chooseFile(id: string | null = null) {
    replaceId.current = id; fileInput.current?.click();
  }

  async function remove(doc: Doc) {
    if (!window.confirm(`Delete “${doc.name}” and its indexed content? This cannot be undone.`)) return;
    setError('');
    try { await api(`/documents/${doc.id}`, { method: 'DELETE' }); if (attachedFile?.id === doc.id) setAttachedFile(null); if (focusedDocumentId === doc.id) setFocusedDocumentId(null); await refresh(); }
    catch (err) { setError((err as Error).message); }
  }

  async function updateSupplement(documentId: string, targetId: string | null) {
    if (!activeChatRef.current || busy) return;
    setBusy(true); setError('');
    try {
      await api(`/chats/${activeChatRef.current}/documents/${documentId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplementToDocumentId: targetId }) });
      await refresh();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function ask(value = question) {
    const text = value.trim();
    if ((!text && !stagedFile) || busy) return;
    if (activeChatRef.current && chatDocumentIds.length >= 20 &&
        ((stagedFile && !replaceId.current) || (focusedDocumentId && !chatDocumentIds.includes(focusedDocumentId)))) {
      setError('This chat already has 20 PDFs. Start a new chat to use another.'); return;
    }
    setError(''); setBusy(true); setQuestion('');
    const scopeDocumentId = stagedFile ? undefined : focusedDocumentId || undefined;
    setMessages(previous => [...previous, { id: `temp-${Date.now()}`, role: 'user', body: text, citations: [], attachment_name: attachedFile?.name }]);
    try {
      let sendDocumentId = attachedFile?.id || focusedDocumentId || undefined;
      if (stagedFile) {
        setUploading(true);
        const replacing = replaceId.current;
        const chunkSize = 1 * 1024 * 1024;
        const totalChunks = Math.ceil(stagedFile.size / chunkSize);
        const upload = await api<{ uploadId: string }>(`/uploads`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: stagedFile.name, fileSize: stagedFile.size, totalChunks, replacingDocumentId: replacing || undefined })
        });
        for (let index = 0; index < totalChunks; index++) {
          let sent = false;
          for (let retry = 0; retry < 3 && !sent; retry++) {
            try {
              const body = new FormData(); body.append('chunk', stagedFile.slice(index * chunkSize, Math.min(stagedFile.size, (index + 1) * chunkSize)), stagedFile.name);
              await api(`/uploads/${upload.uploadId}/chunks/${index}`, { method: 'PUT', body });
              sent = true;
            } catch (error) {
              if (retry === 2) throw error;
              await new Promise(resolve => setTimeout(resolve, 500 * (retry + 1)));
            }
          }
          setUploadProgress(Math.round(((index + 1) / totalChunks) * 100));
        }
        const uploaded = await api<{ id: string }>(`/uploads/${upload.uploadId}/complete`, { method: 'POST' });
        sendDocumentId = uploaded.id;
        setStagedFile(null); replaceId.current = null;
        setAttachedFile(null);
        setFocusedDocumentId(null);
        setUploading(false);
        setUploadProgress(100);
        let ready = false;
        for (let attempt = 0; attempt < 90; attempt++) {
          const currentDocs = await api<Doc[]>('/documents', undefined, false);
          setDocs(currentDocs);
          const current = currentDocs.find(doc => doc.id === uploaded.id);
          if (current?.status === 'failed') {
            setAttachedFile(null);
            setFocusedDocumentId(null);
            throw new Error(current.last_error || current.error || 'PDF processing failed');
          }
          if (current?.ready && !current.processing) { ready = true; break; }
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!ready) throw new Error('PDF processing is taking longer than expected. It remains in your library; try again in a moment.');
      }
      let chatId = activeChatRef.current;
      if (!chatId) {
        const created = await api<Chat>('/chats', { method: 'POST' });
        chatId = created.id; activeChatRef.current = chatId; newChatRef.current = false; setActiveChatId(chatId);
      }
      if (!text && sendDocumentId) {
        await api(`/chats/${chatId}/documents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ documentId: sendDocumentId }) });
      } else {
        await api('/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: text, chatId, documentId: sendDocumentId, scopeDocumentId }) });
      }
      setAttachedFile(null);
      await refresh();
    } catch (err) { setError((err as Error).message); setQuestion(text); await refresh().catch(() => {}); }
    finally { setUploading(false); setUploadProgress(0); setBusy(false); }
  }

  async function logout() {
    await api('/auth/logout', { method: 'POST' }); setUser(null); setDocs([]); setChats([]); setMessages([]); setChatDocumentIds([]); setChatDocuments([]); setStagedFile(null); setAttachedFile(null); setFocusedDocumentId(null); activeChatRef.current = null; setActiveChatId(null); setMenuOpen(false);
  }

  if (loading) return <main className="flex min-h-screen items-center justify-center"><LoaderCircle className="animate-spin text-emerald-700" /></main>;

  if (!user) return (
    <main className="min-h-screen bg-[#f8faf7] lg:grid lg:grid-cols-2">
      <div className="relative hidden min-h-screen overflow-hidden bg-[#103d35] p-14 text-white lg:flex lg:flex-col lg:justify-between">
        <div className="absolute -right-40 top-14 h-[480px] w-[480px] rounded-full border border-white/10" />
        <div className="absolute -right-24 top-32 h-[320px] w-[320px] rounded-full border border-white/10" />
        <div className="relative flex items-center gap-3 text-xl font-semibold tracking-tight"><div className="rounded-xl bg-white/15 p-2"><BookOpenText size={22} /></div> clarity<span className="text-[#a3dfbd]">.</span></div>
        <div className="relative max-w-lg"><span className="mb-7 inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-4 py-2 text-sm text-[#c7ebd5]"><Sparkles size={15} /> Your knowledge, at your fingertips</span>
          <h1 className="text-6xl leading-[1.1] font-semibold tracking-[-.06em]">Answers you can <span className="text-[#b6e6c6]">trace back.</span></h1>
          <p className="mt-6 max-w-md text-lg leading-relaxed text-[#b8d5c7]">Bring your PDFs together. Ask anything. Get clear answers with the exact pages they came from.</p>
        </div>
        <div className="relative flex items-center gap-3 text-sm text-[#b8d5c7]"><ShieldCheck size={18} /> Your documents stay in your account. Relevant excerpts are sent to our AI provider for answers.</div>
      </div>
      <div className="flex min-h-screen items-center justify-center px-6 py-12">
        <div className="w-full max-w-[420px]">
          <div className="mb-12 flex items-center gap-2 text-xl font-semibold text-[#12483b] lg:hidden"><BookOpenText size={24} /> clarity.</div>
          <div className="mb-9"><div className="mb-3 text-sm font-semibold uppercase tracking-[.18em] text-emerald-700">Your workspace</div><h2 className="text-4xl font-semibold tracking-tight text-[#1c332b]">{authMode === 'signup' ? 'Create your account' : 'Welcome back'}</h2><p className="mt-3 text-[#738079]">{authMode === 'signup' ? 'Start finding answers in the documents that matter.' : 'Your documents are ready when you are.'}</p></div>
          <form onSubmit={submitAuth} className="space-y-5">
            <label className="block text-sm font-semibold text-[#34483d]">Email address<input type="email" required autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="you@example.com" className="mt-2 w-full rounded-xl border border-[#dbe5db] bg-white px-4 py-3.5 font-normal outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" /></label>
            <label className="block text-sm font-semibold text-[#34483d]">Password<input type="password" required minLength={10} autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} placeholder="At least 10 characters" className="mt-2 w-full rounded-xl border border-[#dbe5db] bg-white px-4 py-3.5 font-normal outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" /></label>
            {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
            <button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#12684e] px-4 py-3.5 font-semibold text-white transition hover:bg-[#0d513d] disabled:opacity-50">{busy ? <LoaderCircle size={18} className="animate-spin" /> : <>{authMode === 'signup' ? 'Create account' : 'Sign in'} <ArrowRight size={18} /></>}</button>
          </form>
          <p className="mt-7 text-center text-sm text-[#728077]">{authMode === 'signup' ? 'Already have an account?' : 'New to clarity?'} <button className="font-semibold text-[#12684e] hover:underline" onClick={() => { setAuthMode(authMode === 'signup' ? 'login' : 'signup'); setError(''); }}>{authMode === 'signup' ? 'Sign in' : 'Create account'}</button></p>
          <div className="mt-14 flex items-center justify-center gap-2 text-xs text-[#98a79a]"><ShieldCheck size={14} /> Other users cannot access your documents; relevant excerpts are processed by our AI provider.</div>
        </div>
      </div>
    </main>
  );

  return (
    <div className="flex h-screen min-h-[600px] bg-white text-[#202123]">
      <input className="hidden" ref={fileInput} type="file" accept=".pdf,application/pdf" onChange={event => onFile(event.target.files?.[0])} />
      {menuOpen && <button aria-label="Close menu" className="fixed inset-0 z-20 bg-black/30 md:hidden" onClick={() => setMenuOpen(false)} />}
      <aside className={`fixed inset-y-0 left-0 z-30 flex w-[270px] flex-col bg-[#f9f9f9] transition-transform md:static md:translate-x-0 ${menuOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="flex h-16 items-center justify-between px-4"><div className="flex items-center gap-2 text-lg font-semibold tracking-tight"><span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#202123] text-white"><BookOpenText size={17} /></span> Clarity</div><button className="md:hidden" onClick={() => setMenuOpen(false)}><X size={20} /></button></div>
        <div className="flex-1 overflow-y-auto px-3 pb-5 scrollbar-thin">
          <button onClick={newChat} disabled={busy} className="mb-6 flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-medium hover:bg-[#ececec] disabled:opacity-50"><Plus size={18} /> New chat</button>
          <div className="mb-2 px-3 text-xs font-semibold text-[#777]">Chats</div>
          <div className="space-y-0.5">
            {chats.map(chat => <div key={chat.id} className={`group flex items-center rounded-lg ${activeChatId === chat.id ? 'bg-[#e7e7e7]' : 'hover:bg-[#ececec]'}`}>
              <button onClick={() => void selectChat(chat.id)} disabled={busy} title={chat.title} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 text-left text-sm disabled:opacity-60"><MessageSquare size={15} className="shrink-0" /><span className="truncate">{chat.title}</span></button>
              <button onClick={() => void deleteChat(chat)} disabled={busy} aria-label={`Delete chat ${chat.title}`} className="px-2 py-2 text-[#777] opacity-0 hover:text-red-600 group-hover:opacity-100 focus:opacity-100"><Trash2 size={14} /></button>
            </div>)}
          </div>
          <div className="mt-8 mb-2 flex items-center justify-between px-3 text-xs font-semibold text-[#777]"><span>Documents in this chat</span><span>{chatDocumentIds.length}/20</span></div>
          <div className="space-y-0.5">{docs.filter(doc => chatDocumentIds.includes(doc.id)).map(doc => <div key={doc.id} className="group rounded-lg px-3 py-2 hover:bg-[#ececec]">
            <div className="flex items-center gap-2 text-sm"><FileText size={15} className="shrink-0 text-[#666]" /><span className="min-w-0 flex-1 truncate" title={doc.name}>{doc.name}</span></div>
            <div className="mt-1 pl-6 text-xs text-[#777]">{doc.processing ? 'Processing…' : doc.status === 'failed' ? 'Failed' : doc.ready ? `${doc.page_count} pages ready` : 'Waiting'}</div>
            {doc.last_error && <p className="mt-1 pl-6 text-xs text-red-600">{doc.last_error}</p>}
            {chatDocumentIds.length > 1 && <label className="mt-1 flex items-center gap-1 pl-6 text-xs text-[#777]">Updates
              <select aria-label={`Relationship for ${doc.name}`} value={chatDocuments.find(link => link.id === doc.id)?.supplementToDocumentId || ''}
                onChange={event => void updateSupplement(doc.id, event.target.value || null)} disabled={busy} className="min-w-0 flex-1 rounded border border-[#ddd] bg-white px-1 py-0.5 disabled:opacity-50">
                <option value="">Independent PDF</option>
                {chatDocuments.filter(link => link.id !== doc.id).map(link => <option key={link.id} value={link.id}>{link.name}</option>)}
              </select>
            </label>}
            <div className="mt-1 flex justify-end gap-3 text-xs text-[#777]"><button disabled={!doc.ready || !!doc.processing || busy} aria-pressed={focusedDocumentId === doc.id} onClick={() => { setStagedFile(null); replaceId.current = null; setAttachedFile(null); setFocusedDocumentId(focusedDocumentId === doc.id ? null : doc.id); }} className="hover:text-[#222] disabled:opacity-40">{focusedDocumentId === doc.id ? 'Search all' : 'Use in chat'}</button><button disabled={!!doc.processing || busy} onClick={() => chooseFile(doc.id)} title="Replace this PDF with a new version" aria-label={`Replace ${doc.name}`} className="flex items-center gap-1 hover:text-[#222] disabled:opacity-40"><RefreshCw size={13} /> Replace</button><button onClick={() => void remove(doc)} title="Delete PDF" className="hover:text-red-600"><Trash2 size={13} /></button></div>
          </div>)}</div>
        </div>
        <div className="border-t border-[#e9e9e9] p-3"><div className="flex items-center gap-3 rounded-lg p-2"><div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#555] text-sm font-semibold text-white">{user.email[0].toUpperCase()}</div><div className="min-w-0 flex-1 truncate text-xs">{user.email}</div><button title="Sign out" aria-label="Sign out" onClick={() => void logout()} className="text-[#666] hover:text-black"><LogOut size={17} /></button></div></div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between px-5 md:px-7"><div className="flex items-center gap-3"><button className="md:hidden" onClick={() => setMenuOpen(true)} aria-label="Open menu"><Menu size={21} /></button><h1 className="max-w-[55vw] truncate text-lg font-semibold">Clarity</h1></div><button onClick={newChat} aria-label="New chat" className="rounded-lg p-2 text-[#555] hover:bg-[#f2f2f2]"><Plus size={20} /></button></header>
        {error && <div role="alert" className="mx-5 mt-4 flex items-center justify-between rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700 md:mx-10"><span>{error}</span><button aria-label="Dismiss" onClick={() => setError('')}><X size={16} /></button></div>}
        <div className="flex-1 overflow-y-auto px-5 py-8 scrollbar-thin md:px-10">
          <div className="mx-auto max-w-3xl">
            {messages.length === 0 ? <div className="appear flex min-h-[55vh] flex-col items-center justify-center text-center"><div className="mb-6 flex h-12 w-12 items-center justify-center rounded-full bg-[#202123] text-white"><BookOpenText size={24} /></div><h2 className="text-2xl font-semibold tracking-tight md:text-3xl">What can I help with?</h2><div className="mt-8 flex max-w-xl flex-wrap justify-center gap-2">{starterQuestions.map(item => <button key={item} onClick={() => void ask(item)} className="rounded-full border border-[#e5e5e5] bg-white px-4 py-2 text-sm text-[#555] transition hover:bg-[#f5f5f5]">{item}</button>)}</div></div> :
              <div className="space-y-9 pb-10">{messages.map(message => <div key={message.id} className={`appear flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                {message.role === 'user' ? <div className="max-w-[85%] rounded-3xl bg-[#f4f4f4] px-5 py-3 text-sm leading-relaxed">{!message.body && message.attachment_name && <div className="flex items-center gap-2 text-xs"><FileText size={15} /><span className="truncate">{message.attachment_name}</span></div>}{message.body}</div> : <div className="w-full max-w-2xl"><div className="mb-3 flex items-center gap-2 text-xs font-semibold text-[#777]"><span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#202123] text-white"><BookOpenText size={13} /></span> Clarity</div><div className="whitespace-pre-wrap text-[15px] leading-7">{message.body}</div>{message.citations.length > 0 && <div className="mt-5 border-t border-[#eee] pt-4"><div className="mb-3 text-xs font-semibold text-[#777]">Sources · {message.citations.length}</div><div className="flex flex-wrap gap-2">{message.citations.map((citation, i) => <div key={citation.chunkId} className="max-w-full"><button onClick={() => setSourceOpen(sourceOpen === citation.chunkId ? null : citation.chunkId)} className="flex max-w-full items-center gap-2 rounded-lg border border-[#e5e5e5] bg-white px-3 py-2 text-left text-xs hover:bg-[#f7f7f7]"><FileText size={13} className="shrink-0" /><span className="max-w-[190px] truncate">{citation.document}</span> p. {citation.page}<ChevronDown size={12} className={sourceOpen === citation.chunkId ? 'rotate-180' : ''} /></button>{sourceOpen === citation.chunkId && <div className="mt-2 max-w-md rounded-lg border border-[#e5e5e5] bg-[#fafafa] p-4 text-xs leading-5"><span className="mb-2 block font-semibold">Excerpt {i + 1} · Page {citation.page}</span>{citation.excerpt}</div>}</div>)}</div></div>}</div>}
              </div>)}{busy && <div className="flex items-center gap-2 text-sm text-[#777]"><LoaderCircle size={16} className="animate-spin" /> Thinking...</div>}</div>}
            <div ref={bottom} />
          </div>
        </div>
        <div className="shrink-0 bg-white px-4 pb-3 pt-2 md:px-10"><form className="mx-auto max-w-3xl rounded-[26px] border border-[#e5e5e5] bg-[#f8f8f8] px-3 py-2 shadow-sm focus-within:border-[#bbb]" onSubmit={event => { event.preventDefault(); void ask(); }}>
          {stagedFile && attachedFile && <div className="mb-2 flex max-w-xs items-center gap-3 rounded-xl border border-[#e1e1e1] bg-white px-3 py-2 text-left"><FileText size={20} className="shrink-0 text-[#555]" /><div className="min-w-0 flex-1"><div className="truncate text-sm font-medium" title={attachedFile.name}>{attachedFile.name}</div><div className="text-xs text-[#777]">{uploading ? `Uploading PDF… ${uploadProgress}%` : replaceId.current ? `Replacing ${docs.find(doc => doc.id === replaceId.current)?.name || 'existing PDF'} on Send` : 'Ready to upload on Send'}</div></div><button type="button" disabled={busy} onClick={() => { setAttachedFile(null); setStagedFile(null); replaceId.current = null; }} aria-label="Remove file from composer" title="Remove selected PDF" className="rounded-full p-1 text-[#777] hover:bg-[#eee] disabled:opacity-50"><X size={15} /></button></div>}
          <div className="flex items-center gap-2"><button type="button" disabled={busy} onClick={() => chooseFile()} aria-label="Attach PDF" title="Attach PDF" className="rounded-full p-2 hover:bg-[#e9e9e9] disabled:opacity-50"><Plus size={20} /></button><input aria-label="Message Clarity" value={question} onChange={event => setQuestion(event.target.value)} disabled={busy} maxLength={1000} placeholder={stagedFile ? 'Ask about this PDF (optional)' : 'Message Clarity'} className="min-w-0 flex-1 bg-transparent px-1 py-2 text-sm outline-none placeholder:text-[#888] disabled:opacity-60" /><button aria-label="Send message" type="submit" disabled={(!question.trim() && !stagedFile) || busy} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#202123] text-white disabled:bg-[#ccc]"><Send size={16} /></button></div>
        </form><p className="mx-auto mt-2 max-w-3xl text-center text-[11px] text-[#999]">PDFs up to 25 MiB · Clarity can make mistakes. Check important information.</p></div>
      </main>
    </div>
  );
}

// Instant notes: quick private messages between teammates, one to one or in groups, with files,
// delivered at once over the live connection (live.js), with who is online and typing. Never
// sent by email.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { startCall, startMeeting } from '../calls.js';
import { formatDate, formatSize } from '../format.js';
import { notify, onlineNow, request, subscribe } from '../live.js';
import Avatar from './Avatar.jsx';
import Icon from './Icon.jsx';
import { PeopleSkeleton } from './Loading.jsx';

const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;
const TYPING_EVERY_MS = 2500; // how often "typing" is sent while someone types
const TYPING_SHOWN_MS = 4000; // how long "typing…" stays after the last one arrives

/** Over the socket when it's open; through the plain API when it couldn't be sent. */
async function viaLive(message, path, body) {
  try {
    return await request(message);
  } catch (err) {
    if (!err.offline) throw err;
    return { http: await api(path, { method: 'POST', body }) };
  }
}

const readBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error(`Couldn’t read ${file.name}`));
    reader.readAsDataURL(file);
  });

const nameOf = (person) => person?.name || person?.address?.split('@')[0] || '';
const firstName = (person) => nameOf(person).split(' ')[0];
const fileUrl = (f, download) => `/api/notes/files/${encodeURIComponent(f.id)}${download ? '?download=1' : ''}`;
const isGroup = (t) => t?.kind === 'group';
/** One key per conversation: a teammate's address, or "group:<id>". */
const keyOf = (t) => (isGroup(t) ? `group:${t.id}` : t?.address);
const preview = (note) => (note.deleted ? 'Note deleted' : note.text || (note.files.length ? `Attachment: ${note.files.map((f) => f.name).join(', ')}` : ''));
const REACTIONS = ['👍', '❤️', '😂', '🎉', '✅'];
/** "Today", "Yesterday", or the date, for the line between days in a conversation. */
/** Three dots that wave while someone types. */
function TypingDots() {
  return <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>;
}

function dayLine(iso) {
  const day = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return 'Today';
  if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return day.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', ...(day.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
}

/** A group's picture: two other members' initials, in their colours. */
function GroupAvatar({ group, me, size = '' }) {
  const shown = (group.members || []).filter((m) => m.address !== me).slice(0, 2);
  return (
    <span className={`group-avatar ${size}`} aria-hidden="true">
      {shown.length ? shown.map((m) => <span key={m.address} style={{ background: m.color || '#5f6b7a' }}>{nameOf(m).charAt(0).toUpperCase()}</span>) : <Icon name="people" size={18} />}
    </span>
  );
}

/**
 * The notes panel. `incoming` is the latest note pushed over the live connection; `startWith`
 * opens a conversation straight away (an address or "group:<id>", from a pop-up or a
 * notification). `onRead` lowers the unread badge.
 */
/**
 * `page`: the full Chat window (its own browser/app window) rather than the side panel. `onCall` and
 * `onMeeting` let that window hand calls to the main window, so a call never rings in two places.
 */
export default function InstantNotes({ me, incoming, startWith, onClose, onRead, page = false, onCall, onMeeting }) {
  const [threads, setThreads] = useState(null);
  const [thread, setThread] = useState(null); // the open conversation
  const [view, setView] = useState('list'); // 'list' | 'chat' | 'new-group' | 'group-info'
  const [notes, setNotes] = useState([]);
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(onlineNow); // addresses online; null when unknown
  const [typing, setTyping] = useState({}); // "<conversation key>|<address>" -> when "typing" arrived
  const [, setTick] = useState(0);
  const [query, setQuery] = useState(''); // filters the conversation list
  const [filter, setFilter] = useState('all'); // all | unread | groups
  const [replyTo, setReplyTo] = useState(null); // the note being answered
  const [picked, setPicked] = useState(null); // the note whose actions are showing (tap on phones)
  const [editing, setEditing] = useState(null); // my note being edited in the box below
  const [priority, setPriority] = useState(''); // '' | 'important' | 'urgent' for the next note
  const [mentions, setMentions] = useState([]); // addresses @mentioned in the box
  const [mentionQuery, setMentionQuery] = useState(null); // { q, start } while typing "@na"
  const [forwarding, setForwarding] = useState(null); // the note being forwarded (picker open)
  const [forwardQuery, setForwardQuery] = useState('');
  const [pinIndex, setPinIndex] = useState(0);
  const [toast, setToast] = useState('');
  const [tab, setTab] = useState('chat'); // chat | files | pinned
  const [listIntro, setListIntro] = useState(true); // rows rise in once, when the list first loads
  const [quiet, setQuiet] = useState(null);
  const [menuFor, setMenuFor] = useState(null); // the note whose "more" menu is open
  const [menuUp, setMenuUp] = useState(false); // not enough room below: the menu opens upwards
  const [launched, setLaunched] = useState(0); // bumps on each send: the arrow flies off // the note just sent: no hover menu until the mouse moves
  const wide = useWide(page ? '(min-width: 720px)' : '(min-width: 1100px)');
  const seen = useRef(new Set()); // notes already there when the chat opened (only new ones animate in)
  const smoothScroll = useRef(false);
  const pendingCaret = useRef(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const at = pendingCaret.current;
    pendingCaret.current = null;
    textBox.current?.focus();
    textBox.current?.setSelectionRange(at, at);
  }, [text]);
  const bottom = useRef(null);
  const textBox = useRef(null);
  const picker = useRef(null);
  const lastTyping = useRef(0);
  const current = useRef(null);
  current.current = thread;

  const loadThreads = () =>
    api('/notes/threads')
      .then((list) => {
        setThreads(list);
        // Keep the open group's name and members up to date (or close it if I'm no longer in it).
        const open = current.current;
        if (isGroup(open)) {
          const fresh = list.find((t) => keyOf(t) === keyOf(open));
          if (fresh) setThread(fresh);
          else {
            setThread(null);
            setView('list');
          }
        }
      })
      .catch((err) => setError(err.message));
  useEffect(() => { loadThreads(); }, []);
  useEffect(() => {
    if (!threads || !listIntro) return undefined;
    const timer = setTimeout(() => setListIntro(false), 900);
    return () => clearTimeout(timer);
  }, [threads, listIntro]);

  const people = (threads || []).filter((t) => !isGroup(t));
  const needle = query.trim().toLowerCase();
  const shownThreads = (threads || []).filter((t) => (filter !== 'unread' || t.unread) && (filter !== 'groups' || isGroup(t))
    && (!needle || `${isGroup(t) ? t.name : nameOf(t)} ${t.address || ''}`.toLowerCase().includes(needle)));

  // Who is online and typing, "Seen" the moment a note is read, and group changes.
  useEffect(() => subscribe((message) => {
    if (['hello', 'closed', 'presence'].includes(message.type)) setOnline(onlineNow());
    else if (message.type === 'typing') {
      const conversation = message.group ? `group:${message.group}` : message.from;
      setTyping((t) => ({ ...t, [`${conversation}|${message.from}`]: Date.now() }));
    } else if (message.type === 'note') {
      const n = message.note;
      setTyping((t) => ({ ...t, [`${n.group ? `group:${n.group}` : n.from}|${n.from}`]: 0 }));
    } else if (message.type === 'note-read') {
      const open = current.current;
      if (message.group && isGroup(open) && open.id === message.group) {
        setNotes((list) => list.map((n) => (n.from !== message.by && !(n.readBy || []).includes(message.by) ? { ...n, readBy: [...(n.readBy || []), message.by], read: true } : n)));
      } else if (!message.group && open?.address === message.by) {
        setNotes((list) => list.map((n) => (n.to === message.by ? { ...n, read: true } : n)));
      }
    } else if (message.type === 'note-update') {
      // A reaction or a deletion, from me in another window or from someone in the conversation.
      setNotes((list) => list.map((n) => (n.id === message.note.id ? { ...n, ...message.note } : n)));
      if (message.note.deleted) loadThreads();
    } else if (message.type === 'group') {
      loadThreads();
    }
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const replaceNote = (note) => setNotes((list) => list.map((n) => (n.id === note.id ? { ...n, ...note } : n)));
  async function react(note, emoji) {
    setPicked(null);
    try { replaceNote(await api(`/notes/${note.id}/react`, { method: 'POST', body: { emoji } })); }
    catch (err) { setError(err.message); }
  }
  async function removeNote(note) {
    setPicked(null);
    try {
      replaceNote(await api(`/notes/${note.id}`, { method: 'DELETE' }));
      loadThreads();
    } catch (err) { setError(err.message); }
  }
  function answer(note) {
    setPicked(null);
    setReplyTo(note);
    textBox.current?.focus();
  }
  function startEdit(note) {
    setPicked(null);
    setReplyTo(null);
    setEditing(note);
    setText(note.text || '');
    setPriority(note.priority || '');
    setMentions(note.mentions || []);
    setTimeout(() => textBox.current?.focus(), 0);
  }
  function cancelEdit() {
    setEditing(null);
    setText('');
    setPriority('');
    setMentions([]);
  }
  const flash = (message) => {
    setToast(message);
    setTimeout(() => setToast((current) => (current === message ? '' : current)), 2200);
  };
  async function togglePin(note) {
    setPicked(null);
    try {
      replaceNote(await api(`/notes/${note.id}/pin`, { method: 'POST', body: { pinned: !note.pinned } }));
      flash(note.pinned ? 'Unpinned' : 'Pinned to the top of this chat');
    } catch (err) { setError(err.message); }
  }
  async function copyNote(note) {
    setPicked(null);
    try { await navigator.clipboard.writeText(note.text || ''); flash('Copied'); } catch { setError('Couldn’t copy on this device.'); }
  }
  async function forwardTo(note, t) {
    setForwarding(null);
    setForwardQuery('');
    try {
      await api('/notes', { method: 'POST', body: { ...(isGroup(t) ? { group: t.id } : { to: t.address }), forwardOf: note.id } });
      flash(`Forwarded to ${isGroup(t) ? t.name : nameOf(t)}`);
      loadThreads();
    } catch (err) { setError(err.message); }
  }
  // "@Name" for an address, as typed in the box and shown in the note.
  const mentionName = (address) => firstName(memberOf(address));
  const mentionChoices = mentionQuery && isGroup(thread)
    ? thread.members.filter((m) => m.address !== me && `${nameOf(m)} ${m.address}`.toLowerCase().includes(mentionQuery.q)).slice(0, 6)
    : [];
  function pickMention(member) {
    const box = textBox.current;
    const caret = box ? box.selectionStart : text.length;
    const insert = `@${firstName(member)} `;
    const next = text.slice(0, mentionQuery.start) + insert + text.slice(caret);
    setText(next);
    setMentions((list) => (list.includes(member.address) ? list : [...list, member.address]));
    setMentionQuery(null);
    // Put the caret after the name as soon as the new text is on screen (before the next key).
    pendingCaret.current = mentionQuery.start + insert.length;
  }
  // A note's text with its @mentions highlighted (mine stand out more).
  const withMentions = (n) => {
    const list = (n.mentions || []).map((a) => ({ a, name: `@${mentionName(a)}` })).filter((m) => m.name.length > 1);
    if (!list.length) return n.text;
    const pattern = new RegExp(`(${list.map((m) => m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\  const jumpTo = (id) => {')).join('|')})`, 'g');
    return n.text.split(pattern).map((part, i) => {
      const hit = list.find((m) => m.name === part);
      return hit ? <span key={i} className={`note-mention ${hit.a === me ? 'me' : ''}`}>{part}</span> : part;
    });
  };
  const jumpTo = (id) => {
    const node = document.getElementById(`note-${id}`);
    if (!node) return;
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 1200);
  };

  // "typing…" fades by itself when no more arrive.
  const typers = (t) => {
    const prefix = `${keyOf(t)}|`;
    return Object.entries(typing)
      .filter(([k, at]) => k.startsWith(prefix) && Date.now() - at < TYPING_SHOWN_MS)
      .map(([k]) => k.slice(prefix.length));
  };
  const anyTyping = Object.values(typing).some((at) => Date.now() - at < TYPING_SHOWN_MS);
  useEffect(() => {
    if (!anyTyping) return undefined;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [anyTyping]);
  const typingText = (t) => {
    const who = typers(t);
    if (!who.length) return '';
    if (!isGroup(t)) return `${firstName(t)} is typing`;
    const names = who.map((a) => firstName(t.members.find((m) => m.address === a) || { address: a }));
    return names.length > 2 ? `${names.length} people are typing` : `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} typing`;
  };

  const isOnline = (t) => (online ? online.has(t.address) : Boolean(t.online));
  const onlineCount = (g) => g.members.filter((m) => m.address !== me && isOnline(m)).length;

  useEffect(() => {
    if (startWith && threads) {
      const found = threads.find((t) => keyOf(t) === startWith);
      if (found) open(found);
    }
  }, [startWith, threads]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (menuFor) setMenuFor(null);
      else if (forwarding) setForwarding(null);
      else if (mentionQuery) setMentionQuery(null);
      else if (picked) setPicked(null);
      else if (editing) cancelEdit();
      else if (replyTo) setReplyTo(null);
      else if (view === 'group-info') setView('chat');
      else if (view !== 'list') backToList();
      else if (!page) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, onClose, picked, replyTo, editing, forwarding, mentionQuery, menuFor]); // eslint-disable-line react-hooks/exhaustive-deps

  // A note pushed while the panel is open: into the open conversation, or the list's preview.
  useEffect(() => {
    if (!incoming) return;
    const conversation = incoming.group ? `group:${incoming.group}` : incoming.from === me ? incoming.to : incoming.from;
    if (keyOf(thread) === conversation && view !== 'list') {
      setNotes((list) => (list.some((n) => n.id === incoming.id) ? list : [...list, incoming]));
      if (incoming.from !== me) markRead(thread);
    }
    loadThreads();
  }, [incoming]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Straight to the latest when a chat opens; new notes after that glide into view.
    bottom.current?.scrollIntoView({ block: 'end', behavior: smoothScroll.current ? 'smooth' : 'auto' });
    if (notes.length) smoothScroll.current = true;
  }, [notes]);

  // The "more" menu opens downwards; upwards if it would run off the bottom and fits above;
  // otherwise the chat scrolls just enough to show it.
  useLayoutEffect(() => {
    if (!menuFor || menuUp) return;
    const menu = document.querySelector('.note-more-menu');
    const list = menu?.closest('.notes-list');
    if (!menu || !list) return;
    const box = list.getBoundingClientRect();
    const rect = menu.getBoundingClientRect();
    if (rect.bottom <= box.bottom) return;
    const pill = menu.parentElement.getBoundingClientRect();
    if (pill.top - 6 - rect.height >= box.top) setMenuUp(true);
    else menu.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [menuFor, menuUp]);

  // The "more" menu closes on a click anywhere else.
  useEffect(() => {
    if (!menuFor) return undefined;
    const away = (e) => { if (!e.target.closest?.('.note-more-menu, .note-more-btn')) setMenuFor(null); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [menuFor]);

  // Someone starts typing while you're at the latest message: bring their bubble into view.
  const typingNow = thread ? typers(thread).length : 0;
  useEffect(() => {
    const list = bottom.current?.parentElement;
    if (!typingNow || !list) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 160) {
      setTimeout(() => bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }), 60);
    }
  }, [typingNow]);

  async function markRead(t) {
    const target = isGroup(t) ? { group: t.id } : { with: t.address };
    const answer = await viaLive({ type: 'read', ...target }, '/notes/read', target).catch(() => ({}));
    const changed = answer.http ? answer.http.changed : answer.changed;
    if (changed) onRead(changed);
  }

  async function open(t) {
    setThread(t);
    setView('chat');
    setError('');
    setReplyTo(null);
    setPicked(null);
    setEditing(null);
    setPriority('');
    setMentions([]);
    setPinIndex(0);
    setTab('chat');
    smoothScroll.current = false;
    const list = await api(isGroup(t) ? `/notes?group=${encodeURIComponent(t.id)}` : `/notes?with=${encodeURIComponent(t.address)}`).catch((err) => { setError(err.message); return []; });
    seen.current = new Set(list.map((n) => n.id));
    setNotes(list);
    if (t.unread) {
      await markRead(t);
      loadThreads();
    }
  }

  function backToList() {
    setThread(null);
    setView('list');
    setError('');
    loadThreads();
  }

  function addFiles(list) {
    setError('');
    const picked = [...list];
    const tooBig = picked.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) return setError(`${tooBig.name} is larger than 10 MB`);
    setFiles((existing) => {
      const next = [...existing, ...picked].slice(0, MAX_FILES);
      if (existing.length + picked.length > MAX_FILES) setError(`Up to ${MAX_FILES} files in one note`);
      return next;
    });
  }

  async function send(e) {
    e?.preventDefault();
    if (busy || (!text.trim() && !files.length && !editing)) return;
    setBusy(true);
    setError('');
    // Only people whose @Name is still in the text count as mentioned.
    const stillMentioned = mentions.filter((a) => text.includes(`@${mentionName(a)}`));
    try {
      if (editing) {
        replaceNote(await api(`/notes/${editing.id}`, { method: 'PATCH', body: { text, mentions: stillMentioned, priority: priority || null } }));
        setEditing(null);
        setText('');
        setPriority('');
        setMentions([]);
        return;
      }
      const target = isGroup(thread) ? { group: thread.id } : { to: thread.address };
      const body = {
        ...target, text, ...(replyTo && { replyTo: replyTo.id }),
        ...(priority && { priority }), ...(stillMentioned.length && { mentions: stillMentioned }),
        files: await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, data: await readBase64(f) }))),
      };
      const answer = await viaLive({ type: 'note', ...body }, '/notes', body);
      const note = answer.http || answer.note;
      lastTyping.current = 0;
      setNotes((list) => (list.some((n) => n.id === note.id) ? list : [...list, note]));
      setQuiet(note.id);
      setLaunched((n) => n + 1);
      setText('');
      setFiles([]);
      setReplyTo(null);
      setPriority('');
      setMentions([]);
      loadThreads();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // A group rings everyone else in it, up to what a call can hold.
  function callThread(video) {
    if (!thread) return;
    const to = isGroup(thread) ? thread.members.map((m) => m.address).filter((a) => a !== me).slice(0, 5) : [thread.address];
    setError('');
    if (onCall) onCall({ to, video });
    else startCall({ to, video }).catch((err) => setError(err.message));
  }

  const memberOf = (address) => (isGroup(thread) ? thread.members.find((m) => m.address === address) : null) || { address };
  const seenBy = (n) => (n.readBy || []).map((a) => nameOf(memberOf(a)));

  // Up/Down (and Home/End) move between chats in the list, like a menu.
  const moveInList = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = [...e.currentTarget.parentElement.querySelectorAll('.notes-thread')];
    const at = items.indexOf(e.currentTarget);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : at + (e.key === 'ArrowDown' ? 1 : -1);
    if (items[next]) {
      e.preventDefault();
      items[next].focus();
    }
  };

  const listHead = (
    <>
            <div className="notes-who notes-title">
              <strong>{page ? 'Chat' : 'Notes'}</strong>
              <span className="muted small">Private to your team · never emailed</span>
            </div>
            {people.length >= 2 && (
              <button type="button" className="icon-btn notes-call" aria-label="New group" title="New group" onClick={() => { setView('new-group'); setError(''); }}>
                <Icon name="personAdd" />
              </button>
            )}
            <button type="button" className="icon-btn notes-call" aria-label="New meeting with a link" title="New meeting with a link to share" onClick={() => (onMeeting ? onMeeting() : startMeeting({ video: true }).catch((err) => setError(err.message)))}>
              <Icon name="videocam" />
            </button>
    </>
  );
  // A chat that moves (a new message lifts it to the top) glides there instead of jumping.
  const threadsBox = useRef(null);
  const threadRects = useRef(new Map());
  const order = shownThreads.map(keyOf).join('|');
  useLayoutEffect(() => {
    const box = threadsBox.current;
    if (!box) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const next = new Map();
    box.querySelectorAll('.notes-thread[data-key]').forEach((row) => {
      const rect = row.getBoundingClientRect();
      next.set(row.dataset.key, rect.top);
      const before = threadRects.current.get(row.dataset.key);
      if (reduce || before === undefined || Math.abs(before - rect.top) < 1) return;
      row.animate([{ transform: `translateY(${before - rect.top}px)` }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    });
    threadRects.current = next;
  }, [order]);

  const listBody = (
        <div ref={threadsBox} className={`notes-threads ${listIntro ? 'intro' : ''}`} role="navigation" aria-label="Chats">
          {threads?.length > 0 && (
            <div className="notes-tools">
              <label className="notes-search">
                <Icon name="search" size={17} />
                <input type="search" placeholder="Search people and groups" aria-label="Search conversations" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <div className="notes-filters" role="group" aria-label="Show">
                {[['all', 'All'], ['unread', `Unread${threads.some((t) => t.unread) ? ` · ${threads.filter((t) => t.unread).length}` : ''}`], ['groups', 'Groups']].map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={filter === value} className={filter === value ? 'on' : ''} onClick={() => setFilter(value)}>{label}</button>
                ))}
              </div>
            </div>
          )}
          {!threads && <PeopleSkeleton />}
          {threads?.length === 0 && <div className="muted notes-empty">Nobody else on your team yet. The admin adds people in the Admin console.</div>}
          {threads?.length > 0 && !shownThreads.length && (
            <div className="muted notes-empty">{query.trim() ? `Nobody matches “${query.trim()}”.` : filter === 'unread' ? 'You’re all caught up.' : 'No groups yet. Start one with the people button above.'}</div>
          )}
          {shownThreads.map((t) => (
            <button
              key={keyOf(t)}
              data-key={keyOf(t)}
              type="button"
              className={`notes-thread ${t.unread ? 'unread' : ''} ${thread && keyOf(t) === keyOf(thread) ? 'active' : ''}`}
              aria-current={thread && keyOf(t) === keyOf(thread) ? 'true' : undefined}
              aria-label={[
                isGroup(t) ? `${t.name}, group of ${t.members.length}` : `${nameOf(t)}${isOnline(t) ? ', online' : ''}`,
                t.unread ? `${t.unread} unread` : '',
                typingText(t) || (t.last
                  ? `last message from ${t.last.from === me ? 'you' : isGroup(t) ? nameOf(t.members.find((m) => m.address === t.last.from) || { address: t.last.from }) : nameOf(t)}: ${preview(t.last)}, ${formatDate(t.last.at)}`
                  : 'no messages yet'),
              ].filter(Boolean).join(', ')}
              onClick={() => open(t)}
              onKeyDown={moveInList}
            >
              {isGroup(t) ? (
                <GroupAvatar group={t} me={me} />
              ) : (
                <span className="presence-wrap">
                  <Avatar url={t.avatarUrl} person={t} color={t.color} />
                  {isOnline(t) && <span className="presence-dot" title="Online" />}
                </span>
              )}
              <span className="notes-thread-text">
                <span className="notes-thread-top">
                  <strong>{isGroup(t) ? t.name : nameOf(t)}</strong>
                  {t.last && <span className="muted small">{formatDate(t.last.at)}</span>}
                </span>
                <span className={`small notes-preview ${typingText(t) ? 'notes-typing' : 'muted'}`}>
                  {typingText(t) ? <><TypingDots />{isGroup(t) ? typingText(t) : 'typing'}</> : (t.last
                    ? `${t.last.from === me ? 'You: ' : isGroup(t) ? `${firstName(t.members.find((m) => m.address === t.last.from) || { address: t.last.from })}: ` : ''}${preview(t.last)}`
                    : isGroup(t) ? `${t.members.length} people · say hello` : 'Send the first note')}
                </span>
              </span>
              {t.unread > 0 && <span key={t.unread} className="notes-badge" aria-hidden="true">{t.unread}</span>}
            </button>
          ))}
        </div>
  );

  // Chat | Files | Pinned, like a Teams chat.
  const sharedFiles = notes.filter((n) => !n.deleted).flatMap((n) => n.files.map((f) => ({ ...f, note: n })));
  const pinnedList = notes.filter((n) => n.pinned && !n.deleted);
  const tabsBar = (
    <div className="notes-tabs" role="tablist" aria-label="Chat sections">
      {[['chat', 'Chat', 0], ['files', 'Files', sharedFiles.length], ['pinned', 'Pinned', pinnedList.length]].map(([value, label, count]) => (
        <button key={value} type="button" role="tab" aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} className={tab === value ? 'on' : ''} onClick={() => setTab(value)}
          onKeyDown={(e) => {
            const order = ['chat', 'files', 'pinned'];
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            e.preventDefault();
            const next = order[(order.indexOf(value) + (e.key === 'ArrowRight' ? 1 : 2)) % 3];
            setTab(next);
            e.currentTarget.parentElement.querySelector(`[data-tab="${next}"]`)?.focus();
          }}
          data-tab={value}
        >
          {label}{count > 0 && <span className="notes-tab-count">{count}</span>}
        </button>
      ))}
    </div>
  );
  const filesTab = (
    <div className="notes-side-tab">
      {!sharedFiles.length && <div className="notes-tab-empty"><Icon name="attach" size={30} /><strong>No files yet</strong><span className="muted small">Files shared in this chat show up here.</span></div>}
      {sharedFiles.map((f) => (
        <a key={f.id} className="notes-file-row" href={fileUrl(f, !IMAGE.test(f.type))} target={IMAGE.test(f.type) ? '_blank' : undefined} rel="noreferrer" download={IMAGE.test(f.type) ? undefined : f.name}>
          {IMAGE.test(f.type) ? <img src={fileUrl(f)} alt="" loading="lazy" /> : <span className="notes-file-icon"><Icon name="attach" size={18} /></span>}
          <span className="notes-pick-text">
            <strong>{f.name}</strong>
            <small>{formatSize(f.size)} · {f.note.from === me ? 'You' : nameOf(isGroup(thread) ? memberOf(f.note.from) : thread)} · {formatDate(f.note.at)}</small>
          </span>
          <Icon name="download" size={18} />
        </a>
      ))}
    </div>
  );
  const pinnedTab = (
    <div className="notes-side-tab">
      {!pinnedList.length && <div className="notes-tab-empty"><Icon name="pin" size={30} /><strong>Nothing pinned</strong><span className="muted small">Pin a note from its menu to keep it here for everyone.</span></div>}
      {pinnedList.map((n) => (
        <div key={n.id} className="notes-pin-row">
          <button type="button" onClick={() => { setTab('chat'); setTimeout(() => jumpTo(n.id), 80); }}>
            <strong>{n.from === me ? 'You' : nameOf(isGroup(thread) ? memberOf(n.from) : thread)} <small>{formatDate(n.at)}</small></strong>
            <span>{n.text || preview(n)}</span>
          </button>
          <button type="button" className="icon-btn" aria-label="Unpin" title="Unpin" onClick={() => togglePin(n)}><Icon name="close" size={16} /></button>
        </div>
      ))}
    </div>
  );

  return (
    <aside className={`notes-panel ${wide ? 'wide' : ''} ${page ? 'notes-page' : ''}`} role={page ? 'main' : 'dialog'} aria-label={page ? 'Chat' : 'Instant notes'}>
      {wide && (
        <div className="notes-side">
          <header className="notes-head notes-side-head">{listHead}</header>
          {listBody}
        </div>
      )}
      <div className="notes-main">
      <header className="notes-head">
        {view === 'chat' && thread ? (
          <>
            <button type="button" className="icon-btn" aria-label="All notes" onClick={backToList}>
              <Icon name="back" />
            </button>
            {isGroup(thread) ? (
              <button type="button" className="notes-who-btn" title="Group info" onClick={() => setView('group-info')}>
                <GroupAvatar group={thread} me={me} size="sm" />
                <span className="notes-who">
                  <strong>{thread.name}</strong>
                  <span className={`small ${typingText(thread) ? 'notes-typing' : 'muted'}`} aria-live="polite">
                    {typingText(thread) ? <><TypingDots />{typingText(thread)}</> : `${thread.members.length} people${onlineCount(thread) ? ` · ${onlineCount(thread)} online` : ''}`}
                  </span>
                </span>
              </button>
            ) : (
              <>
                <span className="presence-wrap">
                  <Avatar url={thread.avatarUrl} person={thread} color={thread.color} size="sm" />
                  {isOnline(thread) && <span className="presence-dot" title="Online" />}
                </span>
                <div className="notes-who">
                  <strong>{nameOf(thread)}</strong>
                  <span className={`small ${typingText(thread) ? 'notes-typing' : 'muted'}`} aria-live="polite">
                    {typingText(thread) ? <><TypingDots />{typingText(thread)}</> : (isOnline(thread) ? 'Online now' : thread.address)}
                  </span>
                </div>
              </>
            )}
            {isGroup(thread) && (
              <button type="button" className="icon-btn" aria-label="Group info" title="Group info" onClick={() => setView('group-info')}>
                <Icon name="info" />
              </button>
            )}
            <button type="button" className="icon-btn notes-call" aria-label={`Voice call ${nameOf(thread)}`} title="Voice call" onClick={() => callThread(false)}>
              <Icon name="call" />
            </button>
            <button type="button" className="icon-btn notes-call" aria-label={`Video call ${nameOf(thread)}`} title="Video call" onClick={() => callThread(true)}>
              <Icon name="videocam" />
            </button>
          </>
        ) : view === 'new-group' || view === 'group-info' ? (
          <>
            <button type="button" className="icon-btn" aria-label="Back" onClick={() => (view === 'group-info' ? setView('chat') : backToList())}>
              <Icon name="back" />
            </button>
            <div className="notes-who">
              <strong>{view === 'new-group' ? 'New group' : 'Group info'}</strong>
              <span className="muted small">{view === 'new-group' ? 'A private group for notes with several teammates.' : thread?.name}</span>
            </div>
          </>
        ) : wide ? (
          <div className="notes-who notes-title">
            <strong>Chat</strong>
            <span className="muted small">Private to your team · never emailed</span>
          </div>
        ) : listHead}
        {!page && (
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        )}
      </header>

      {view === 'list' && (wide ? (
        <div className="notes-pick-chat">
          <span className="notes-pick-icon"><Icon name="chat" size={34} /></span>
          <strong>Your chats</strong>
          <span className="muted small">Pick someone on the left to start chatting, or make a group.</span>
        </div>
      ) : listBody)}

      {view === 'new-group' && (
        <GroupForm
          people={people}
          onCancel={backToList}
          onSaved={async (group) => {
            const list = await api('/notes/threads');
            setThreads(list);
            const fresh = list.find((t) => isGroup(t) && t.id === group.id);
            if (fresh) open(fresh);
          }}
        />
      )}

      {view === 'group-info' && thread && (
        <GroupInfo
          group={thread}
          me={me}
          people={people}
          onChanged={loadThreads}
          onLeft={backToList}
        />
      )}

      {view === 'chat' && thread && (
        // Keyed by conversation, so switching chats fades the new one in.
        <div className="notes-chat" key={keyOf(thread)}>
          {tabsBar}
          {tab === 'files' && filesTab}
          {tab === 'pinned' && pinnedTab}
          {tab === 'chat' && (<>
          {(() => {
            const pinnedNotes = notes.filter((n) => n.pinned && !n.deleted).sort((a, b) => b.pinned.at.localeCompare(a.pinned.at));
            if (!pinnedNotes.length) return null;
            const shown = pinnedNotes[pinIndex % pinnedNotes.length];
            return (
              <div className="notes-pinned">
                <button
                  type="button"
                  className="notes-pinned-main"
                  title={pinnedNotes.length > 1 ? 'Show it, then the next pinned note' : 'Show the pinned note'}
                  onClick={() => { jumpTo(shown.id); setPinIndex((i) => i + 1); }}
                >
                  <Icon name="pin" size={16} />
                  <span>
                    <strong>{pinnedNotes.length > 1 ? `Pinned ${(pinIndex % pinnedNotes.length) + 1} of ${pinnedNotes.length}` : 'Pinned'}</strong>
                    <small>{shown.text || preview(shown)}</small>
                  </span>
                </button>
                <button type="button" className="icon-btn" aria-label="Unpin" title="Unpin" onClick={() => togglePin(shown)}><Icon name="close" size={16} /></button>
              </div>
            );
          })()}
          <div className="notes-list" role="log" aria-live="polite" aria-relevant="additions" aria-label={`Messages with ${isGroup(thread) ? thread.name : nameOf(thread)}`}>
            {notes.length === 0 && (
              <div className="notes-hello">
                {isGroup(thread) ? <GroupAvatar group={thread} me={me} size="lg" /> : <Avatar url={thread.avatarUrl} person={thread} color={thread.color} size="lg" />}
                <strong>{isGroup(thread) ? thread.name : nameOf(thread)}</strong>
                <span className="muted small">{isGroup(thread) ? `No notes yet. Say hello to all ${thread.members.length}.` : `No notes yet. Say hello to ${firstName(thread)}.`}</span>
                <div className="notes-starters">
                  {['👋 Hi!', 'Got a minute?', 'Thanks!', 'Can we talk today?'].map((starter) => (
                    <button key={starter} type="button" onClick={() => { setText(starter); textBox.current?.focus(); }}>{starter}</button>
                  ))}
                </div>
              </div>
            )}
            {notes.map((n, i) => {
              const mine = n.from === me;
              const newDay = !notes[i - 1] || new Date(notes[i - 1].at).toDateString() !== new Date(n.at).toDateString();
              // Back-to-back notes from the same person sit closer together, like one message.
              const follows = !newDay && notes[i - 1]?.from === n.from && new Date(n.at) - new Date(notes[i - 1].at) < 5 * 60_000;
              const sender = memberOf(n.from);
              const reactions = Object.entries(n.reactions || {}).filter(([, who]) => who.length);
              const quotedFrom = n.replyTo && (n.replyTo.from === me ? 'You' : nameOf(isGroup(thread) ? memberOf(n.replyTo.from) : thread));
              return (
                <div key={n.id} className={`note-wrap ${follows ? 'follows' : ''} ${mine ? 'mine' : 'theirs'} ${seen.current.has(n.id) ? '' : 'fresh'}`}>
                {newDay && <div className="note-day"><span>{dayLine(n.at)}</span></div>}
                <div className="note-row">
                {!mine && (
                  <span className="note-avatar" aria-hidden="true">
                    {!follows && <Avatar url={(isGroup(thread) ? sender : thread).avatarUrl} person={isGroup(thread) ? sender : thread} color={(isGroup(thread) ? sender : thread).color} size="sm" />}
                  </span>
                )}
                <div
                  id={`note-${n.id}`}
                  onMouseMove={quiet === n.id ? () => setQuiet(null) : undefined}
                  className={`note ${quiet === n.id ? 'quiet' : ''} ${mine ? 'mine' : 'theirs'} ${n.deleted ? 'deleted' : ''} ${picked === n.id ? 'picked' : ''} ${n.priority ? `prio-${n.priority}` : ''} ${(n.mentions || []).includes(me) ? 'mentions-me' : ''} ${editing?.id === n.id ? 'editing' : ''}`}
                  role="article"
                  tabIndex={0}
                  aria-label={`${mine ? 'You' : isGroup(thread) ? nameOf(sender) : nameOf(thread)}, ${formatDate(n.at)}${n.priority ? `, ${n.priority}` : ''}${(n.mentions || []).includes(me) ? ', mentions you' : ''}`}
                  aria-keyshortcuts="Enter"
                  onClick={(e) => { if (!n.deleted && !e.target.closest('a, button')) setPicked((id) => (id === n.id ? null : n.id)); }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || n.deleted) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setPicked((id) => (id === n.id ? null : n.id));
                    }
                  }}
                >
                  {!follows && (
                    <div className="note-head">
                      {!mine && <strong style={isGroup(thread) ? { color: sender.color || 'var(--brand)' } : undefined}>{isGroup(thread) ? nameOf(sender) : nameOf(thread)}</strong>}
                      <time dateTime={n.at}>{formatDate(n.at)}</time>
                      {n.editedAt && !n.deleted && <span className="note-edited">Edited</span>}
                      {n.pinned && <Icon name="pin" size={12} className="note-head-pin" />}
                    </div>
                  )}
                  {n.replyTo && !n.deleted && (
                    <button type="button" className="note-quote" onClick={() => jumpTo(n.replyTo.id)}>
                      <strong>{quotedFrom}</strong>
                      <span>{n.replyTo.text || 'A note'}</span>
                    </button>
                  )}
                  {n.deleted && <p className="note-deleted"><Icon name="trash" size={14} /> {mine ? 'You deleted this note' : 'This note was deleted'}</p>}
                  {!n.deleted && (
                    <div className={`note-actions ${menuFor === n.id ? 'menu-open' : ''}`} role="toolbar" aria-label="Message actions">
                      {REACTIONS.map((emoji) => (
                        <button key={emoji} type="button" className={`note-emoji ${(n.reactions?.[emoji] || []).includes(me) ? 'on' : ''}`} aria-label={`React ${emoji}`} aria-pressed={(n.reactions?.[emoji] || []).includes(me)} title={`React ${emoji}`} onClick={() => { setMenuFor(null); react(n, emoji); }}>{emoji}</button>
                      ))}
                      <span className="note-actions-sep" />
                      <button type="button" aria-label="Reply" title="Reply" onClick={() => { setMenuFor(null); answer(n); }}><Icon name="reply" size={17} /></button>
                      <button
                        type="button"
                        className={`note-more-btn ${menuFor === n.id ? 'on' : ''}`}
                        aria-label="More actions"
                        title="More"
                        aria-haspopup="menu"
                        aria-expanded={menuFor === n.id}
                        onClick={() => { setMenuUp(false); setMenuFor((id) => (id === n.id ? null : n.id)); }}
                      >
                        <Icon name="moreVert" size={17} />
                      </button>
                      {menuFor === n.id && (
                        <div className={`note-more-menu ${menuUp ? 'up' : ''}`} role="menu" aria-label="Message options">
                          <button type="button" role="menuitem" onClick={() => { setMenuFor(null); answer(n); }}><Icon name="reply" size={18} />Reply</button>
                          <button type="button" role="menuitem" onClick={() => { setMenuFor(null); setPicked(null); setForwarding(n); }}><Icon name="forward" size={18} />Forward</button>
                          {n.text && <button type="button" role="menuitem" onClick={() => { setMenuFor(null); copyNote(n); }}><Icon name="copy" size={18} />Copy text</button>}
                          <button type="button" role="menuitem" onClick={() => { setMenuFor(null); togglePin(n); }}><Icon name="pin" size={18} />{n.pinned ? 'Unpin' : 'Pin to the top'}</button>
                          {mine && n.text && <button type="button" role="menuitem" onClick={() => { setMenuFor(null); startEdit(n); }}><Icon name="edit" size={18} />Edit</button>}
                          {mine && (
                            <>
                              <span className="note-more-sep" role="separator" />
                              <button type="button" role="menuitem" className="danger" onClick={() => { setMenuFor(null); removeNote(n); }}><Icon name="trash" size={18} />Delete for everyone</button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {!n.deleted && (n.priority || n.forwarded) && (
                    <span className="note-labels">
                      {n.priority && <span className={`note-priority ${n.priority}`}><Icon name={n.priority === 'urgent' ? 'bell' : 'important'} size={12} />{n.priority === 'urgent' ? 'Urgent' : 'Important'}</span>}
                      {n.forwarded && <span className="note-forwarded"><Icon name="forward" size={13} />Forwarded{n.forwarded.from !== me ? ` from ${firstName(memberOf(n.forwarded.from))}` : ''}</span>}
                    </span>
                  )}
                  {n.text && <p>{withMentions(n)}</p>}
                  {n.files.map((f) =>
                    IMAGE.test(f.type) ? (
                      <a key={f.id} className="note-image" href={fileUrl(f)} target="_blank" rel="noreferrer">
                        <img src={fileUrl(f)} alt={f.name} loading="lazy" />
                      </a>
                    ) : (
                      <a key={f.id} className="note-file" href={fileUrl(f, true)} download={f.name}>
                        <Icon name="attach" size={18} />
                        <span className="note-file-name">{f.name}</span>
                        <span className="note-file-size">{formatSize(f.size)}</span>
                      </a>
                    ),
                  )}
                  {(follows || (mine && (isGroup(thread) ? seenBy(n).length > 0 : n.read))) && (
                    <span className="note-time" title={mine && isGroup(thread) && seenBy(n).length ? `Seen by ${seenBy(n).join(', ')}` : undefined}>
                      {follows && n.pinned && <Icon name="pin" size={11} className="note-time-pin" />}
                      {follows && formatDate(n.at)}
                      {follows && n.editedAt && ' · Edited'}
                      {mine && !isGroup(thread) && n.read && `${follows ? ' · ' : ''}Seen`}
                      {mine && isGroup(thread) && seenBy(n).length > 0 && `${follows ? ' · ' : ''}Seen by ${seenBy(n).length === thread.members.length - 1 ? 'everyone' : seenBy(n).length}`}
                    </span>
                  )}
                  {reactions.length > 0 && (
                    <span className="note-reactions">
                      {reactions.map(([emoji, who]) => (
                        <button
                          key={`${emoji}-${who.length}`}
                          type="button"
                          className={who.includes(me) ? 'on' : ''}
                          title={who.map((a) => (a === me ? 'You' : nameOf(isGroup(thread) ? memberOf(a) : thread))).join(', ')}
                          aria-label={`${emoji} ${who.length}: ${who.map((a) => (a === me ? 'You' : nameOf(isGroup(thread) ? memberOf(a) : thread))).join(', ')}. ${who.includes(me) ? 'Remove your reaction' : 'React the same'}`}
                          aria-pressed={who.includes(me)}
                          onClick={() => react(n, emoji)}
                        >{emoji}<b>{who.length}</b></button>
                      ))}
                    </span>
                  )}
                </div>
                </div>
                </div>
              );
            })}
            {(() => {
              const who = typers(thread);
              const person = who.length ? (isGroup(thread) ? memberOf(who[0]) : thread) : null;
              return (
                <div className={`note-typing ${who.length ? 'on' : ''}`} aria-hidden="true">
                  <div className="note-typing-inner">
                    {person && <Avatar url={person.avatarUrl} person={person} color={person.color} size="sm" />}
                    <div className="note-typing-bubble"><span /><span /><span /></div>
                    {who.length > 1 && <small className="note-typing-more">+{who.length - 1}</small>}
                  </div>
                </div>
              );
            })()}
            <div ref={bottom} />
          </div>

          <form className={`notes-compose ${priority ? `prio-${priority}` : ''}`} onSubmit={send}>
            {editing && (
              <div className="notes-replying editing">
                <Icon name="edit" size={16} />
                <span>
                  <strong>Editing your note</strong>
                  <small>Enter saves · Esc cancels</small>
                </span>
                <button type="button" className="icon-btn" aria-label="Cancel editing" onClick={cancelEdit}><Icon name="close" size={16} /></button>
              </div>
            )}
            {priority && (
              <div className={`notes-priority-chip ${priority}`}>
                <Icon name={priority === 'urgent' ? 'bell' : 'important'} size={14} />
                {priority === 'urgent' ? 'Urgent: everyone in this chat also gets it in their notifications' : 'Marked Important'}
                <button type="button" aria-label="Remove" onClick={() => setPriority('')}><Icon name="close" size={14} /></button>
              </div>
            )}
            {mentionChoices.length > 0 && (
              <div className="notes-mention-list" role="listbox" aria-label="Mention someone">
                {mentionChoices.map((m, i) => (
                  <button key={m.address} type="button" role="option" aria-selected={i === 0} className={i === 0 ? 'first' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(m)}>
                    <Avatar url={m.avatarUrl} person={m} color={m.color} size="sm" />
                    <span className="notes-pick-text"><strong>{nameOf(m)}</strong><small>{m.address}</small></span>
                  </button>
                ))}
              </div>
            )}
            {replyTo && (
              <div className="notes-replying">
                <Icon name="reply" size={16} />
                <span>
                  <strong>Replying to {replyTo.from === me ? 'yourself' : nameOf(isGroup(thread) ? memberOf(replyTo.from) : thread)}</strong>
                  <small>{preview(replyTo)}</small>
                </span>
                <button type="button" className="icon-btn" aria-label="Cancel reply" onClick={() => setReplyTo(null)}><Icon name="close" size={16} /></button>
              </div>
            )}
            {files.length > 0 && (
              <div className="notes-files">
                {files.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="file-pill">
                    {f.name} <span className="muted">({formatSize(f.size)})</span>
                    <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                      <Icon name="close" size={14} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="notes-compose-row">
              <button type="button" className="icon-btn" title="Attach files (up to 5, 10 MB each)" aria-label="Attach files" onClick={() => picker.current.click()}>
                <Icon name="attach" />
              </button>
              <input ref={picker} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
              <button
                type="button"
                className={`icon-btn notes-prio-btn ${priority}`}
                onMouseDown={(e) => e.preventDefault()}
                title={priority === 'urgent' ? 'Urgent (tap for normal)' : priority === 'important' ? 'Important (tap for Urgent)' : 'Mark as Important or Urgent'}
                aria-label="Importance"
                onClick={() => setPriority((p) => (p === '' ? 'important' : p === 'important' ? 'urgent' : ''))}
              >
                <Icon name={priority === 'urgent' ? 'bell' : 'important'} />
              </button>
              <label className="sr-only" htmlFor="note-text">Note to {isGroup(thread) ? thread.name : nameOf(thread)}</label>
              <textarea
                ref={textBox}
                id="note-text"
                rows={1}
                maxLength={4000}
                placeholder={`Note to ${isGroup(thread) ? thread.name : nameOf(thread)}…`}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  // "@" then a few letters in a group: suggest who to mention.
                  const upto = e.target.value.slice(0, e.target.selectionStart);
                  const typed = /(^|\s)@([\p{L}\p{N}._-]{0,30})$/u.exec(upto);
                  setMentionQuery(typed && isGroup(thread) ? { q: typed[2].toLowerCase(), start: upto.length - typed[2].length - 1 } : null);
                  if (e.target.value && Date.now() - lastTyping.current > TYPING_EVERY_MS) {
                    lastTyping.current = Date.now();
                    notify(isGroup(thread) ? { type: 'typing', group: thread.id } : { type: 'typing', to: thread.address });
                  }
                }}
                onKeyDown={(e) => {
                  if (mentionChoices.length && (e.key === 'Enter' || e.key === 'Tab')) {
                    e.preventDefault();
                    pickMention(mentionChoices[0]);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) send(e);
                }}
              />
              <button className="notes-send" disabled={busy || (!text.trim() && !files.length)} aria-label={busy ? 'Sending' : editing ? 'Save' : 'Send'} title={editing ? 'Save (Enter)' : 'Send (Enter)'}>
                <Icon key={launched} name={busy ? 'refresh' : editing ? 'check' : 'send'} size={19} className={busy ? 'spin' : launched ? 'notes-send-arrow' : ''} />
              </button>
            </div>
          </form>
          </>)}
        </div>
      )}
      </div>
      {forwarding && (
        <div className="notes-forward" role="dialog" aria-label="Forward note">
          <div className="notes-forward-card">
            <div className="notes-forward-head">
              <strong>Forward to…</strong>
              <button type="button" className="icon-btn" aria-label="Close" onClick={() => { setForwarding(null); setForwardQuery(''); }}><Icon name="close" size={18} /></button>
            </div>
            <p className="notes-forward-preview">{forwarding.text || preview(forwarding)}</p>
            <label className="notes-search">
              <Icon name="search" size={16} />
              <input autoFocus placeholder="Search people and groups" value={forwardQuery} onChange={(e) => setForwardQuery(e.target.value)} />
            </label>
            <div className="notes-forward-list">
              {(threads || [])
                .filter((t) => `${isGroup(t) ? t.name : nameOf(t)} ${t.address || ''}`.toLowerCase().includes(forwardQuery.trim().toLowerCase()))
                .map((t) => (
                  <button key={keyOf(t)} type="button" onClick={() => forwardTo(forwarding, t)}>
                    {isGroup(t) ? <GroupAvatar group={t} me={me} size="sm" /> : <Avatar url={t.avatarUrl} person={t} color={t.color} size="sm" />}
                    <span className="notes-pick-text"><strong>{isGroup(t) ? t.name : nameOf(t)}</strong><small>{isGroup(t) ? `${t.members.length} people` : t.address}</small></span>
                    <Icon name="send" size={16} />
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}
      {toast && <div className="notes-toast" role="status">{toast}</div>}
      {error && <div className="alert notes-error" role="alert">{error}</div>}
    </aside>
  );
}

/** True on screens wide enough for the chat list and the chat side by side. */
function useWide(query = '(min-width: 1100px)') {
  const [wide, setWide] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return undefined;
    const update = () => setWide(list.matches);
    list.addEventListener('change', update);
    update();
    return () => list.removeEventListener('change', update);
  }, [query]);
  return wide;
}

/** Choose teammates with ticks. */
function PeoplePicker({ people, chosen, onToggle, disabled = () => false }) {
  return (
    <div className="people-picker">
      {people.map((p) => (
        <label key={p.address} className={`people-pick ${chosen.includes(p.address) ? 'on' : ''}`}>
          <input type="checkbox" checked={chosen.includes(p.address)} disabled={disabled(p)} onChange={() => onToggle(p.address)} />
          <Avatar url={p.avatarUrl} person={p} color={p.color} size="sm" />
          <span className="people-pick-text">
            <strong>{nameOf(p)}</strong>
            <span className="muted small">{p.address}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function GroupForm({ people, onCancel, onSaved }) {
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = (a) => setChosen((list) => (list.includes(a) ? list.filter((x) => x !== a) : [...list, a]));

  async function create(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await api('/notes/groups', { method: 'POST', body: { name, members: chosen } }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <form className="group-form" onSubmit={create}>
      <label className="field">
        <span>Group name</span>
        <input autoFocus maxLength={60} placeholder="e.g. Sales team" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="group-form-label">
        <strong>People</strong> <span className="muted small">{chosen.length} chosen · at least 2</span>
      </div>
      <PeoplePicker people={people} chosen={chosen} onToggle={toggle} />
      {error && <div className="alert">{error}</div>}
      <div className="group-form-actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !name.trim() || chosen.length < 2}>{busy ? 'Creating…' : 'Create group'}</button>
      </div>
    </form>
  );
}

function GroupInfo({ group, me, people, onChanged, onLeft }) {
  const owner = group.createdBy === me;
  const [name, setName] = useState(group.name);
  const [chosen, setChosen] = useState(group.members.map((m) => m.address).filter((a) => a !== me));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const original = group.members.map((m) => m.address).filter((a) => a !== me);
  // Everyone can add people; only whoever made the group can take them out.
  const toggle = (a) => setChosen((list) => (list.includes(a) ? list.filter((x) => x !== a) : [...list, a]));
  const changed = name.trim() !== group.name || chosen.length !== original.length || chosen.some((a) => !original.includes(a));

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      if (name.trim() !== group.name) await api(`/notes/groups/${group.id}`, { method: 'PATCH', body: { name } });
      if (chosen.length !== original.length || chosen.some((a) => !original.includes(a))) await api(`/notes/groups/${group.id}`, { method: 'PATCH', body: { members: chosen } });
      setMessage({ ok: true, text: 'Saved.' });
      onChanged();
    } catch (err) {
      setMessage({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    setBusy(true);
    try {
      await api(`/notes/groups/${group.id}/leave`, { method: 'POST' });
      onLeft();
    } catch (err) {
      setMessage({ ok: false, text: err.message });
      setBusy(false);
    }
  }

  const creator = group.members.find((m) => m.address === group.createdBy);
  return (
    <form className="group-form" onSubmit={save}>
      <label className="field">
        <span>Group name</span>
        <input maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="group-form-label">
        <strong>People</strong>{' '}
        <span className="muted small">
          {chosen.length + 1} in the group · made by {group.createdBy === me ? 'you' : nameOf(creator || { address: group.createdBy })}
          {!owner && ' · you can add people'}
        </span>
      </div>
      <PeoplePicker people={people} chosen={chosen} onToggle={toggle} disabled={(p) => !owner && original.includes(p.address)} />
      {message && <div className={message.ok ? 'notify-ok' : 'alert'}>{message.text}</div>}
      <div className="group-form-actions">
        <button type="button" className="btn btn-ghost group-leave" disabled={busy} onClick={leave}>
          <Icon name="logout" size={18} /> Leave group
        </button>
        <button className="btn btn-primary" disabled={busy || !changed || !name.trim()}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}

// Keeps a Yjs document and its awareness (who is here, where their cursor is) in sync through the
// relay (server/relay.mjs). The relay only forwards frames to everyone else in the room, so the peers
// run the Yjs sync handshake among themselves:
//   - on connect, once the page has dealt with the relay's hello (opts.onHello: it decides there which
//     copy of the document it brings, saving.js), and whenever someone joins, a peer sends sync step 1
//     (its state vector) and its awareness state; every peer answers a step 1 with step 2 (the updates
//     the asker is missing);
//   - after that, each local document update and awareness change is broadcast as it happens.
// Answers go to the whole room, and Yjs ignores updates it already has, so extra copies are harmless.
//
// Frame layout from the relay: [4-byte sender peer id][varuint message type][payload].
// Message types follow y-websocket: 0 = sync (y-protocols/sync), 1 = awareness update.
// The relay's own messages are JSON text frames; the page's saves go to it the same way (sendControl).

import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { Observable } from 'lib0/observable';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
export const ROOM_FULL = 4001;
export const OUTDATED = 4009;
export const ROOM_CLOSED = 4010;
const STABLE_AFTER = 10_000; // a connection that lasted this long resets the wait between attempts
export const ROOM_LOCK = 'interview-pad: in a room'; // see stayAwake()

/**
 * Chrome freezes the tabs in the background, all but the few used last, for most of every minute, and
 * hangs up a frozen page's WebSocket: whoever had been in several other tabs would leave the room and come
 * back, again and again, and what they were running would stand still. It leaves alone a page that holds a
 * Web Lock, so a page in a room holds one (nobody ever waits for it). Returns a function to let go of it.
 */
function stayAwake() {
  let letGo;
  const inRoom = new Promise((resolve) => (letGo = resolve));
  globalThis.navigator?.locks?.request(ROOM_LOCK, { mode: 'shared' }, () => inRoom).catch(() => {}); // no lock: it may freeze
  return letGo;
}

/** The client ids an encoded awareness update speaks for. */
function awarenessClients(update) {
  const d = decoding.createDecoder(update);
  const n = decoding.readVarUint(d);
  const ids = [];
  for (let i = 0; i < n; i++) {
    ids.push(decoding.readVarUint(d));
    decoding.readVarUint(d); // clock
    decoding.readVarString(d); // state JSON
  }
  return ids;
}

/**
 * Events: 'status' (status: 'connecting' | 'connected' | 'disconnected' | 'full' | 'outdated' | 'closed'
 * (this provider was destroyed) | 'room-closed' (the room was closed for good: it doesn't reconnect)).
 * opts.params(): query parameters for each connection. opts.onHello(hello): called with each
 * connection's hello; true to go on and sync, false to stay quiet (the page is reloading).
 * opts.onControl(msg): every relay message, after this provider has handled it. opts.present(): false
 * while the others aren't to see this browser (the person has no name yet); it syncs all the same.
 * opts.yields(): true to let the others connect again first (this page hasn't got the document).
 */
export class RelayProvider extends Observable {
  constructor(url, doc, awareness, { params = () => ({}), onHello = () => true, onControl = () => {}, present = () => true, yields = () => false } = {}) {
    super();
    this.url = url;
    this.params = params;
    this.onHello = onHello;
    this.onControlMsg = onControl;
    this.present = present;
    this.yields = yields;
    this.synced = false; // this connection's hello is dealt with: the document may sync
    this.doc = doc;
    this.awareness = awareness;
    this.ws = null;
    this.status = 'connecting';
    this.peerClients = new Map(); // relay peer id -> awareness client ids seen from that peer
    this.attempt = 0; // connections in a row that didn't last (the wait before the next one doubles)
    this.destroyed = false;
    this.retryTimer = null;
    this.stableTimer = null;

    this.onDocUpdate = (update, origin) => {
      if (origin === this) return;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeUpdate(e, update);
      this.send(encoding.toUint8Array(e));
    };
    // Only our own presence goes out. Everyone else's was sent by its owner, and removals of other
    // people (they timed out here, or our socket dropped) are local bookkeeping, not news.
    this.onAwarenessUpdate = ({ added, updated, removed }) => {
      const me = doc.clientID;
      if (added.includes(me) || updated.includes(me) || removed.includes(me)) this.sendAwareness([me]);
    };
    // Leaving: tell the others right away instead of letting them time us out after 30 s.
    this.onPageHide = () => awarenessProtocol.removeAwarenessStates(awareness, [doc.clientID], 'pagehide');

    doc.on('update', this.onDocUpdate);
    awareness.on('update', this.onAwarenessUpdate);
    window.addEventListener('pagehide', this.onPageHide);
    this.letSleep = stayAwake();
    this.connect();
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', [status]);
  }

  connect() {
    if (this.destroyed) return;
    this.setStatus('connecting');
    const query = new URLSearchParams(Object.entries(this.params()).filter(([, v]) => v != null && v !== ''));
    const ws = new WebSocket(`${this.url}?${query}`);
    this.ws = ws;
    this.synced = false;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      // The wait starts over only once a connection has lasted: a server that takes the connection
      // and closes it at once (busy, or over a limit) is asked again less and less often.
      clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => (this.attempt = 0), STABLE_AFTER);
      this.setStatus('connected');
      // Step 1 and presence wait for the hello (onControl).
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') this.onControl(ev.data);
      else this.onFrame(new Uint8Array(ev.data));
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearTimeout(this.stableTimer);
      // Everyone else's presence is stale now. It comes back with the next connection.
      const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
      awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
      this.peerClients.clear();
      if (this.destroyed) return this.setStatus('closed');
      if (ev.code === OUTDATED) return this.setStatus('outdated'); // a newer server: reload to go on
      if (ev.code === ROOM_CLOSED) return this.setStatus('room-closed'); // for good: nothing to come back to
      const full = ev.code === ROOM_FULL;
      this.setStatus(full ? 'full' : 'disconnected');
      const delay = full ? 15_000 : Math.min(10_000, 500 * 2 ** this.attempt++) + Math.random() * 500 + (this.yields() ? 1500 : 0);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
  }

  send(message) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.synced) this.ws.send(message);
    // Otherwise drop it: the sync handshake on (re)connect brings the others up to date.
  }

  /** A JSON message for the relay itself (saving.js). False if there is no connection to send it on. */
  sendControl(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  sendSyncStep1() {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    syncProtocol.writeSyncStep1(e, this.doc);
    this.send(encoding.toUint8Array(e));
  }

  sendAwareness(clients) {
    if (!this.present()) return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_AWARENESS);
    encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients));
    this.send(encoding.toUint8Array(e));
  }

  onControl(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.t === 'hello') {
      if (!this.onHello(msg)) return;
      this.synced = true;
      this.sendSyncStep1();
      this.sendAwareness([this.doc.clientID]);
    } else if (msg.t === 'join') {
      // A newcomer already sent its step 1 (we answer it when it arrives). Ask for theirs too, in
      // case they have edits we lack, and introduce ourselves.
      this.sendSyncStep1();
      this.sendAwareness([this.doc.clientID]);
    } else if (msg.t === 'leave') {
      const ids = this.peerClients.get(msg.id);
      this.peerClients.delete(msg.id);
      if (ids) {
        const gone = [...ids].filter((id) => id !== this.doc.clientID);
        awarenessProtocol.removeAwarenessStates(this.awareness, gone, this);
      }
    }
    this.onControlMsg(msg);
  }

  onFrame(buf) {
    if (buf.length < 5) return;
    const sender = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
    const d = decoding.createDecoder(buf.subarray(4));
    try {
      const type = decoding.readVarUint(d);
      if (type === MSG_SYNC) {
        if (!this.synced) return; // the page is reloading: this document takes no more part
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.readSyncMessage(d, e, this.doc, this);
        if (encoding.length(e) > 1) this.send(encoding.toUint8Array(e));
      } else if (type === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(d);
        let ids = this.peerClients.get(sender);
        if (!ids) this.peerClients.set(sender, (ids = new Set()));
        for (const id of awarenessClients(update)) ids.add(id);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, this);
      }
    } catch (err) {
      console.warn('interview-pad: ignored a malformed frame', err);
    }
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    window.removeEventListener('pagehide', this.onPageHide);
    this.letSleep();
    this.ws?.close();
    super.destroy();
  }
}

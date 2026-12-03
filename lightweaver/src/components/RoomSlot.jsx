import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';

// A screen inside a room (Looks, Play) puts its one main button, its
// secondary actions and its status line into the room header's slots, so
// every room reads the same way on desktop: tabs on the left, status and the
// main button on the right. Only the active tab's screen fills the slots.
//
// Outside a room shell (Card, Layout, or a screen mounted on its own), and on
// phones, where each screen's own action row is laid out for a thumb, the
// content renders where it is written.
const PHONE = '(max-width: 640px)';

function usePhone() {
  const query = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(PHONE) : null;
  const [phone, setPhone] = useState(() => Boolean(query?.matches));
  useEffect(() => {
    if (!query) return undefined;
    const update = () => setPhone(query.matches);
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, [query]);
  return phone;
}

export function RoomSlot({ name, active = true, children }) {
  const phone = usePhone();
  const [node, setNode] = useState(undefined);
  useLayoutEffect(() => {
    setNode(document.querySelector(`[data-room-slot="${name}"]`) || null);
  }, [name]);
  if (node === undefined) return null;
  if (!node || phone) return children;
  if (!active) return null;
  return createPortal(children, node);
}

import { useSyncExternalStore } from 'react';
import { cardHomeNameVersion, deriveCardHomeName, subscribeCardHomeName } from '../lib/cardHomeName.js';
import { useOptionalCloudLibrary } from '../state/CloudLibraryContext.jsx';

/** The card's name for Card Home, re-read when a rename is saved. */
export function useCardHomeName(link) {
  const cloud = useOptionalCloudLibrary();
  useSyncExternalStore(subscribeCardHomeName, cardHomeNameVersion, cardHomeNameVersion);
  const cardId = link?.card?.id || link?.readiness?.cardId || '';
  const accountName = cloud?.cards?.find?.(card => card.cardId === cardId)?.name || '';
  return { ...deriveCardHomeName({ link, accountName }), cloud };
}

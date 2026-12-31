import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';

/**
 * Pans the map to the selected place ONLY when `focusKey` changes.
 * Typing in a search box, filtering by province, or re-rendering the parent
 * never resets the user's manual pan/zoom position.
 */
export function MapFocus({ lat, lon, focusKey, minZoom = 8 }: { lat: number; lon: number; focusKey: string; minZoom?: number }) {
  const map = useMap();
  const prevKey = useRef<string | null>(null);

  useEffect(() => {
    if (prevKey.current === null) {
      prevKey.current = focusKey;
      return;
    }
    if (prevKey.current !== focusKey) {
      prevKey.current = focusKey;
      map.setView([lat, lon], Math.max(map.getZoom(), minZoom), { animate: false });
    }
  }, [map, lat, lon, focusKey, minZoom]);

  return null;
}

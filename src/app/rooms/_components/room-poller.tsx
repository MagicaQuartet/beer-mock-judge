"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { isFinalRoomStatus } from "@/lib/rooms/status";

export const POLL_INTERVAL_MS = 4000;

/**
 * Polls `/api/rooms/[roomId]/version` every 4 s while the tab is visible and
 * refreshes the page's server data when the room's version or status changes.
 * Stops in a final room (CLOSED/TERMINATED), and on a 404 (room deleted or no
 * longer a participant) after one last refresh.
 */
export function RoomPoller({ roomId, version, status }: { roomId: string; version: number; status: string }) {
  const router = useRouter();
  const seen = useRef(version);
  useEffect(() => {
    seen.current = version;
  }, [version]);

  useEffect(() => {
    if (isFinalRoomStatus(status)) return;
    let stopped = false;
    let inFlight = false;

    async function tick() {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/version`, { cache: "no-store" });
        if (res.status === 404) {
          // The room is gone or the viewer lost access: re-render once (the page
          // then 404s) instead of leaving a live-looking stale page, then stop.
          stopped = true;
          router.refresh();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { version: number; status: string };
        if (data.version !== seen.current || data.status !== status) {
          seen.current = data.version;
          router.refresh();
        }
      } catch {
        // Offline or a transient error: try again on the next tick.
      } finally {
        inFlight = false;
      }
    }

    const timer = setInterval(tick, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [roomId, status, router]);

  return null;
}

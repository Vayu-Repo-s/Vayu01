"use client";

import type { RealtimePostgresChangesPayload } from "@supabase/supabase-js";
import { useEffect, useRef } from "react";
import { createClient } from "@/lib/supabase/client";

type ChangeEvent = "*" | "INSERT" | "UPDATE" | "DELETE";

type UseRealtimeTableArgs = {
  table: string;
  schema?: string;
  event?: ChangeEvent;
  /** PostgREST-style filter, e.g. `workspace_id=eq.<uuid>`. Always scope by workspace. */
  filter?: string;
  /** Payload rows are untyped wire data: parse them before trusting their shape. */
  onChange: (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => void;
};

/**
 * Subscribes to Postgres changes on a table. RLS applies: a user only receives
 * rows they can SELECT. The table must be in the `supabase_realtime` publication.
 */
export function useRealtimeTable({ table, schema = "public", event = "*", filter, onChange }: UseRealtimeTableArgs) {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel(`rt:${schema}:${table}:${filter ?? "all"}`)
      .on("postgres_changes", { event, schema, table, filter }, (payload) => onChangeRef.current(payload))
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [table, schema, event, filter]);
}

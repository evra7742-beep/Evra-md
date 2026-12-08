
import { createClient } from '@supabase/supabase-js';

import {
  BufferJSON,
  initAuthCreds,
  proto
} from '@whiskeysockets/baileys';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error(
    'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY'
  );
}

const supabase = createClient(supabaseUrl, supabaseKey);
const TABLE = 'evra_sessions';

function encode(value) {
  return JSON.parse(
    JSON.stringify(value, BufferJSON.replacer)
  );
}

function decode(value) {
  return JSON.parse(
    JSON.stringify(value),
    BufferJSON.reviver
  );
}

async function saveRow(id, value) {
  const { error } = await supabase
    .from(TABLE)
    .upsert({
      id,
      data: encode(value),
      updated_at: new Date().toISOString()
    });

  if (error) throw error;
}

async function deleteRows(ids) {
  if (!ids.length) return;

  const { error } = await supabase
    .from(TABLE)
    .delete()
    .in('id', ids);

  if (error) throw error;
}

export async function useSupabaseAuthState(
  sessionId = process.env.SESSION_ID || 'evra-md'
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error('Invalid SESSION_ID');
  }

  const credsId = `${sessionId}:creds`;

  const { data: credsRow, error: credsError } =
    await supabase
      .from(TABLE)
      .select('data')
      .eq('id', credsId)
      .maybeSingle();

  if (credsError) throw credsError;

  const creds = credsRow
    ? decode(credsRow.data)
    : initAuthCreds();

  if (!credsRow) {
    await saveRow(credsId, creds);
  }

  const keys = {
    async get(type, ids) {
      const result = {};

      if (!ids.length) return result;

      const prefix = `${sessionId}:key:${type}:`;

      const rowIds = ids.map(id => `${prefix}${id}`);

      const { data, error } = await supabase
        .from(TABLE)
        .select('id, data')
        .in('id', rowIds);

      if (error) throw error;

      for (const row of data || []) {
        const originalId = row.id.slice(prefix.length);

        let value = decode(row.data);

        if (type === 'app-state-sync-key') {
          value = proto.Message.AppStateSyncKeyData.create(
            value
          );
        }

        result[originalId] = value;
      }

      return result;
    },

    async set(data) {
      const rows = [];
      const deletions = [];

      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries)) {
          const rowId = `${sessionId}:key:${type}:${id}`;

          if (value === null || value === undefined) {
            deletions.push(rowId);
          } else {
            rows.push({
              id: rowId,
              data: encode(value),
              updated_at: new Date().toISOString()
            });
          }
        }
      }

      if (rows.length) {
        const { error } = await supabase
          .from(TABLE)
          .upsert(rows);

        if (error) throw error;
      }

      await deleteRows(deletions);
    },

    async clear() {
      const { error } = await supabase
        .from(TABLE)
        .delete()
        .like('id', `${sessionId}:%`);

      if (error) throw error;
    }
  };

  return {
    state: {
      creds,
      keys
    },

    saveCreds: async () => {
      await saveRow(credsId, creds);
    }
  };
}

import { Pool } from 'pg';

// Only the loopback Compose fixture is eligible. Never pass a caller's URL/options to pg.
export async function openDisposablePool(url: string | undefined, max: number): Promise<Pool> {
  const match = /^postgresql:\/\/accesskit:([a-f0-9-]{36})@127\.0\.0\.1:([1-9][0-9]{0,4})\/accesskit_mvp$/.exec(url ?? '');
  if (!match || match[1] !== process.env.POSTGRES_PASSWORD || Number(match[2]) > 65535) {
    throw new Error('Set DATABASE_URL explicitly to the local disposable AccessKit Compose database');
  }

  const pool = new Pool({
    host: '127.0.0.1', port: Number(match[2]), database: 'accesskit_mvp',
    user: 'accesskit', password: match[1], max, connectionTimeoutMillis: 5000,
    options: '-c search_path=public',
    // pg-pool awaits this hook before lending each new physical connection, including reconnects.
    async onConnect(client) {
      const result = await client.query<{ disposable: boolean }>(`
        SELECT current_database() = 'accesskit_mvp' AND current_user = 'accesskit'
           AND current_setting('cluster_name') = 'accesskit_v2_disposable' AS disposable
      `);
      if (result.rows[0]?.disposable !== true) {
        throw new Error('AccessKit requires its disposable Compose database');
      }
    },
  });
  try {
    await pool.query('SELECT 1');
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

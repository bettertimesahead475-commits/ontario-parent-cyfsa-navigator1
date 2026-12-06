import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../../supabase/migrations_pending_approval/create_legal_chatbot_tables.sql', import.meta.url),
  'utf8',
);

it('persists synthetic chat while blocking direct account access', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated');
    await db.exec(migration);
    await db.exec(migration);

    const { rows: [session] } = await db.query<{ id: string }>(
      "insert into chatbot_sessions (user_id) values ('synthetic-owner') returning id",
    );
    await db.query(
      "insert into chatbot_messages (session_id, user_id, role, content) values ($1, 'synthetic-owner', 'user', 'Synthetic question')",
      [session.id],
    );

    for (const role of ['anon', 'authenticated']) {
      await db.exec(role === 'anon' ? 'set role anon' : 'set role authenticated');
      await expect(db.query('select * from chatbot_sessions')).rejects.toMatchObject({ code: '42501' });
      await expect(db.query(
        "insert into chatbot_messages (session_id, user_id, role, content) values ($1, 'synthetic-other', 'user', 'Blocked')",
        [session.id],
      )).rejects.toMatchObject({ code: '42501' });
      await db.exec('reset role');
    }

    await db.query('delete from chatbot_sessions where id = $1', [session.id]);
    const { rows } = await db.query('select count(*)::int as count from chatbot_messages');
    expect(rows).toEqual([{ count: 0 }]);
  } finally {
    await db.close();
  }
});

import { sql, type Kysely } from 'kysely';

/* Dashboard sessions remember the access key that opened them; direct messages leave the project feed. */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('web_sessions').addColumn('key_id', 'text').execute();
  // Older sessions do not say whether a (possibly restricted) key opened them: everyone signs in once more.
  await db.updateTable('web_sessions').set({ revoked_at: Date.now() }).where('revoked_at', 'is', null).execute();

  // The feed is readable by the whole project, and these lines quoted the message.
  await sql`
    update activity set summary = (
      select m.type || ' to ' || coalesce(d.display_name, m.to_developer_id)
      from messages m left join developers d on d.id = m.to_developer_id
      where cast(m.id as text) = activity.ref_id
    )
    where kind = 'message' and ref_type = 'message'
      and ref_id in (select cast(id as text) from messages where to_developer_id is not null)
  `.execute(db);
}

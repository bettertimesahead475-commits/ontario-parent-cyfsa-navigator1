# Navigator memory: SQL contract with the app

Status: **contract for the Migration Engineer. The app side is implemented; the SQL is not part of this change and is
not applied anywhere.** `NAVIGATOR_MEMORY_STORE_CONFIRMED` stays off until it is applied on an approved database.

Owner ids are Firebase uids: `text`, never `uuid`. Note, case, conversation and message ids are `uuid`.

## 1. `navigator_memory_forget_chain(p_user_id text, p_note_id uuid) returns integer`

- Deletes the note `p_note_id` owned by `p_user_id` and **every version in its correction chain** (follow
  `supersedes` and `superseded_by` in both directions, transitively, restricted to `user_id = p_user_id` and the
  note's own `case_id`), including `source_quote`.
- Returns the number of rows deleted. `0` when no such note exists for that owner (another owner's note is `0`,
  never an error, so existence is not revealed).
- Serialized with `navigator_memory_apply` on the same advisory lock (owner + case), so a concurrent edit either
  lands first and its new version is deleted with the chain, or fails with `MEMORY_CONFLICT`.
- `security definer`, `set search_path = public, pg_temp`; `grant execute ... to service_role`; revoke from
  `public`, `anon`, `authenticated`.
- App call (`shared/navigator-ai/supabase-adapters.ts`, `forgetChain`):
  `POST /rest/v1/rpc/navigator_memory_forget_chain {"p_user_id": "<uid>", "p_note_id": "<uuid>"}`; a bare integer
  JSON body is expected. Anything else is treated as `MEMORY_UNAVAILABLE` (503).

## 2. `navigator_memory_apply(p_user_id text, p_case_id uuid, p_ops jsonb)` (existing draft): ownership checks

Raise `MEMORY_NOT_OWNED` with `errcode = '42501'` when, in the batch:
- an insert's `source_session_id` is not a `chatbot_sessions` row with `user_id = p_user_id`;
- an insert's `source_message_id` is not a `chatbot_messages` row with `user_id = p_user_id` (and, when both are
  set, `session_id = source_session_id`);
- an insert's `supersedes`, or a supersede op's `by`, is not a row with `user_id = p_user_id` and
  `case_id is not distinct from p_case_id` (or a record inserted in the same batch).

The app checks the same before calling (`verifyReferences`), so the SQL check is the backstop against races.

## 3. Error tokens the app maps (`memoryErrorFrom`)

| Raised token / SQLSTATE | App error | HTTP |
|---|---|---|
| `MEMORY_CONFLICT` / `40001` (also `40P01`) | `MemoryConflictError` (re-read and retry) | 409 |
| `MEMORY_FULL` / `54000` | `MemoryFullError` | 422 |
| `MEMORY_INVALID` / `22023` (also `22P02`, `23514`) | `MemoryInvalidError` | 400 |
| `MEMORY_NOT_OWNED` / `42501` (also `23503`) | `MemoryOwnershipError` | 404 |
| anything else, including `PGRST202` (function missing) | `MemoryUnavailableError` | 503 |

Raise tokens as the exception message exactly (upper case, underscores): the REST client keeps only such tokens and
drops free-text database messages, which can quote row data.

## 4. Foreign keys (source deletion backstop)

Change `source_session_id` and `source_message_id` from `on delete set null` to `on delete cascade`. The app purges
memory taken from a conversation before deleting it (`purgeSessionMemory`), but a conversation deleted by any other
path, or a turn racing the deletion, would otherwise leave the row and its `source_quote` behind.

## 5. Tests the SQL change should carry (PostgreSQL, synthetic)

Non-UUID owner (e.g. `Xq9kLm2PzR8vT4wY6bN1cD3eF5g2`); chain of three versions deleted with count 3; other owner gets
0 and keeps their rows; concurrent forget and edit leave no version of the chain; grants (only `service_role`).

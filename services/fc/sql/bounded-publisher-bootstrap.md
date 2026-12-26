# Private Stage 1 publisher

Run only in the isolated QA Job. The bootstrap SQL is local to that Job and is
outside the production migration and standard FC startup paths.

Prepare a fresh PostgreSQL database named `teamclu_stage_one_qa_<environment UUID
without hyphens>` and listen on `127.0.0.1` within the Job. Apply the reviewed
Stage 1 migrations and seed the single isolated environment and its same-team A
and B Apps. Provision the dedicated `teamclu_stage_one_qa_publisher` LOGIN with a
temporary SCRAM password, `VALID UNTIL` equal to the absolute run cutoff, and
no role memberships. The database owner runs
[bounded-publisher-bootstrap.sql](bounded-publisher-bootstrap.sql) with the
listed psql variables. The publisher role can read the run scope and execute the
Job-local wrapper. Each wrapper call checks the scope and database clock after
acquiring the environment lock, then invokes the requested native publication
operation. The login role must authenticate with SCRAM in the Job's PostgreSQL
host rules.

From a built FC package, start the feed with:

```sh
node dist/bounded-publisher-server.js "<port>" "<environment UUID>" "<run UUID>" "<cutoff UTC>" "<G1>" "<G2>" "<A UUID>" "<B UUID>"
```

Supply the following private environment variables.

| Variable | Value |
| --- | --- |
| `APP_API_RUNTIME_QA_ENVIRONMENT_ID` | The same isolated environment UUID |
| `APP_API_RUNTIME_QA_DATABASE_URL` | `postgresql://teamclu_stage_one_qa_publisher:<password>@127.0.0.1:<port>/<dedicated database>` |
| `APP_API_RUNTIME_QA_SERVICE_ID` and `APP_API_RUNTIME_QA_SERVICE_TOKEN` | The same dedicated feed identity used by the bounded worker |
| `APP_API_RUNTIME_QA_PUBLISHER_INVENTORY` | The existing inventory shape containing only B |
| `APP_API_RUNTIME_QA_SECRETS_ENCRYPTION_KEY` | The one-run key for opening A's sealed caller credential |

Supply database credentials through the Job's private secret projection. The
listener and database adapter use the same absolute UTC cutoff as the worker.
The listener stops accepting connections at cutoff and allows up to two seconds
for outstanding HTTP connections to drain. Previously dispatched database
operations can settle. The adapter rejects later operations and concurrent
changes that would make a claim select an unexpected generation.

Run the native adapter and listener test from `services/fc` with PostgreSQL 17
tools on PATH:

```sh
STAGE_ONE_BOUNDED_NATIVE_PG=1 node --import tsx --test test/app-api/bounded-publisher-postgres.test.ts
```

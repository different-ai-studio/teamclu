"""Build Prod-only adapters from reviewed whole-file digests and 1-based line ranges.

Never parse SQL at runtime. The image retains the untouched inputs for the
release manifest, for Dev, and for all other migrations.
"""
from pathlib import Path
import hashlib
import sys

HERE = Path(__file__).parent
MIG = 'teamclu_migration_owner'
FUNCTION = 'teamclu_platform_function_owner'
ADMIN = 'teamclu_platform_admin'


def check(predicate, reason):
    return f"""do $guard$ begin
  if ({predicate}) is not true then raise exception '{reason}'; end if;
end $guard$;
"""


def switch(role):
    return f"set local role {role};\n" + check(
        f"session_user='{ADMIN}' and current_user='{role}'", "unexpected DDL role")


def wrap(role, statement, signatures):
    guard = check(f"current_user='{MIG}' and session_user='{ADMIN}'", 'wrong adapter identity')
    for sig in signatures.split(';'):
        name = 'amux.' + sig.removeprefix('new:')
        if name.split('(')[0] + '(' not in statement:
            raise ValueError(f'wrong statement for {name}')
        if sig.startswith('new:'):
            predicate = f"to_regprocedure('{name}') is null"
        else:
            predicate = f"""exists(select from pg_catalog.pg_proc
                where oid=to_regprocedure('{name}') and proowner='{role}'::regrole
                and prokind='f' and prosecdef)"""
        guard += check(predicate, f'unexpected owner or signature for {name}')
    before = after = ''
    if role == FUNCTION and statement.lower().startswith('create '):
        no_create = check(f"not has_schema_privilege('{FUNCTION}','amux','CREATE')",
                          'unexpected amux CREATE')
        before = no_create + f"grant create on schema amux to {FUNCTION};\n"
        after = f"revoke create on schema amux from {FUNCTION};\n" + no_create
    return guard + before + switch(role) + statement + '\n' + switch(MIG) + after


def adapt(stamp, source, ranges):
    lines = source.splitlines(keepends=True)
    out = []
    pos = 0
    for start, end, role, signatures in ranges:
        if not pos < start <= end <= len(lines):
            raise ValueError('invalid owner ranges')
        out.extend(lines[pos:start-1])
        statement = ''.join(lines[start-1:end]).strip()
        # A mixed-owner REVOKE shares one grantee list. Keep the remaining
        # migration-owned targets under the ordinary role.
        if stamp == '20261227140600' and start == 371:
            statement = statement.removesuffix(',') + ' from public,anon,authenticated,service_role;'
            lines[end] = 'revoke all on function ' + lines[end]
        if not statement.endswith(';'):
            raise ValueError('incomplete owner statement')
        out.append(wrap(role, statement, signatures))
        pos = end
    out.extend(lines[pos:])
    sql = ''.join(out)
    if stamp == '20261227141210':
        # Only nested FK cleanup needs an Auth existence check. Grant no
        # table access to the migration role and do not change Auth RLS.
        helper = (HERE / 'guard-user.sql').read_text()
        sql = wrap(FUNCTION, helper, 'new:frozen_guard_user_exists(uuid)') + sql
        for field in ('principal', 'granted_by', 'updated_by', 'created_by'):
            arg = f'old.{field}_user_id'
            old = f'exists(select from auth.users where id={arg})'
            if sql.count(old) != 1:
                raise ValueError('guard reference drift')
            sql = sql.replace(old, f'amux.frozen_guard_user_exists({arg})')
    grants = HERE / (stamp + '.grants.sql')
    return sql + ('\n' + grants.read_text() if grants.exists() else '')


def build(src, target):
    entries = {}
    for row in (HERE / 'owners.tsv').read_text().splitlines():
        stamp, a, b, owner, sig = row.split('\t')
        role = {'admin': ADMIN, 'function': FUNCTION}[owner]
        entries.setdefault(stamp, []).append((int(a), int(b), role, sig))
    target.mkdir()
    outputs = []
    manifest = (HERE / 'inputs.sha256').read_text()
    for row in manifest.splitlines():
        digest, filename = row.split('  ')
        raw = (src / filename).read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError(f'source mismatch: {filename}')
        stamp = filename[:14]
        content = adapt(stamp, raw.decode(), entries.pop(stamp)).encode()
        (target / filename).write_bytes(content)
        outputs.append(hashlib.sha256(content).hexdigest() + '  ' + filename + '\n')
    if entries:
        raise ValueError('missing pinned inputs')
    (target / 'inputs.sha256').write_text(manifest)
    (target / 'outputs.sha256').write_text(''.join(outputs))


if __name__ == '__main__':
    build(Path(sys.argv[1]), Path(sys.argv[2]))

"""Resolve ambiguous column references on the pre-removal schema.

Node 22's node:sqlite lacks sqlite3_set_authorizer. Python's standard library
exposes it, including reads inside predicates and correlated subqueries. Only
schema definitions run here. EXPLAIN compiles the application's SQL without
running it. A failed prepare supplies no evidence for clearing a reference.
"""

import json
import sqlite3
import sys


def bindings(db, sql):
    columns = set()

    def authorize(action, table, column, _database, _trigger):
        if action in (sqlite3.SQLITE_READ, sqlite3.SQLITE_UPDATE) and column:
            columns.add((table.lower(), column.lower()))
        return sqlite3.SQLITE_OK

    db.set_authorizer(authorize)
    try:
        db.execute("EXPLAIN " + sql)
    except sqlite3.Error:
        return None
    return sorted(columns)


def main():
    data = json.load(sys.stdin)
    db = sqlite3.connect(":memory:", cached_statements=0)
    try:
        for ddl in data["schema"]:
            db.execute(ddl)
        json.dump([bindings(db, sql) for sql in data["statements"]], sys.stdout)
    finally:
        db.close()


if __name__ == "__main__":
    main()

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { splitSqlStatements } from './split-sql.mjs';

test('keeps semicolons inside SQL strings and dollar-quoted function bodies', () => {
  const statements = splitSqlStatements(`
    SELECT 'a;b', "semi;colon";
    CREATE FUNCTION sample() RETURNS void AS $body$
    BEGIN
      -- a semicolon in a comment must stay inside the function
      PERFORM 1;
      PERFORM 2;
    END
    $body$ LANGUAGE plpgsql;
  `);

  assert.equal(statements.length, 2);
  assert.match(statements[1], /semicolon in a comment/);
  assert.match(statements[1], /PERFORM 1;\s+PERFORM 2;/);
});

test('splits the complete schema into statements without losing function bodies', async () => {
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  const statements = splitSqlStatements(schema);

  assert.ok(statements.length > 50);
  assert.ok(statements.some((statement) => statement.includes('CREATE OR REPLACE FUNCTION recalculate_rental_tax_year')));
  assert.ok(statements.some((statement) => statement.includes('PERFORM recalculate_rental_tax_year(payment_year);')));
});

test('rejects unterminated quoted SQL', () => {
  assert.throws(() => splitSqlStatements("SELECT 'unfinished"), /Unterminated/);
});

test('treats backslash as literal in standard strings and escape only in E-strings', () => {
  const std = splitSqlStatements("SELECT 'C:\\path\\'; SELECT 2;");
  assert.equal(std.length, 2);
  assert.equal(std[0], "SELECT 'C:\\path\\'");
  assert.equal(std[1], 'SELECT 2');

  const escaped = splitSqlStatements("SELECT E'it\\'s; fine'; SELECT e'end\\\\'; SELECT 3;");
  assert.equal(escaped.length, 3);
  assert.equal(escaped[0], "SELECT E'it\\'s; fine'");
  assert.equal(escaped[1], "SELECT e'end\\\\'");
  assert.equal(escaped[2], 'SELECT 3');

  // Identifier ending in 'e' followed by string must NOT activate escape mode
  const ident = splitSqlStatements("SELECT * FROM t WHERE name='foo\\'; SELECT 4;");
  assert.equal(ident.length, 2);
  assert.equal(ident[1], 'SELECT 4');
});

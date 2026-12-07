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

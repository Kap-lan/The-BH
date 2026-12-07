export function splitSqlStatements(sql) {
  const statements = [];
  let statement = '';
  let quote = null;
  let escapeString = false;
  let dollarQuote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const current = sql[i];
    const next = sql[i + 1];

    if (lineComment) {
      statement += current;
      if (current === '\n') lineComment = false;
      continue;
    }

    if (blockComment) {
      statement += current;
      if (current === '*' && next === '/') {
        statement += next;
        i++;
        blockComment = false;
      }
      continue;
    }

    if (dollarQuote) {
      if (sql.startsWith(dollarQuote, i)) {
        statement += dollarQuote;
        i += dollarQuote.length - 1;
        dollarQuote = null;
      } else {
        statement += current;
      }
      continue;
    }

    if (quote) {
      statement += current;
      if (current === quote) {
        if (next === quote) {
          statement += next;
          i++;
        } else {
          quote = null;
          escapeString = false;
        }
      } else if (escapeString && current === '\\' && next) {
        statement += next;
        i++;
      }
      continue;
    }

    if (current === '-' && next === '-') {
      statement += current + next;
      i++;
      lineComment = true;
    } else if (current === '/' && next === '*') {
      statement += current + next;
      i++;
      blockComment = true;
    } else if (current === "'" || current === '"') {
      const prev = i > 0 ? sql[i - 1] : '';
      const beforePrev = i > 1 ? sql[i - 2] : '';
      escapeString =
        current === "'" &&
        (prev === 'E' || prev === 'e') &&
        !/[A-Za-z0-9_$]/.test(beforePrev);
      quote = current;
      statement += current;
    } else if (current === '$') {
      const match = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (match) {
        dollarQuote = match[0];
        statement += dollarQuote;
        i += dollarQuote.length - 1;
      } else {
        statement += current;
      }
    } else if (current === ';') {
      if (statement.trim()) statements.push(statement.trim());
      statement = '';
    } else {
      statement += current;
    }
  }

  if (statement.trim()) statements.push(statement.trim());
  if (quote || dollarQuote || blockComment) {
    throw new Error('Unterminated quoted string, dollar-quoted block, or block comment in SQL');
  }
  return statements;
}

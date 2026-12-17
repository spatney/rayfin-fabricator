//! The GraphQL gate for documents sent to an app: a document goes through only
//! when it holds exactly one operation of the kind the tool sends. Ask reads
//! with queries ([`read_only`]), and changes data with one mutation at a time
//! ([`one_change`]), which the user approves first. Subscriptions are refused,
//! and so is a mutation sent to read, before anything reaches the app.
//!
//! GraphQL's lexical grammar is small, so this reads the document's tokens
//! rather than parsing it: strings, block strings and comments are skipped,
//! brackets are counted, and each definition at the top level is classified by
//! its first token. A selection, argument or string that happens to say
//! `mutation` is inside brackets or a string, so it's never mistaken for one.

/// The longest document sent.
pub const MAX_DOCUMENT: usize = 20_000;

#[derive(Debug, PartialEq, Eq)]
enum Token<'a> {
  Name(&'a str),
  Open(char),
  Close(char),
  Colon,
  /// Every other punctuator, and numbers and strings: nothing that starts or ends a definition.
  Other,
}

/// What a document asks of the app.
#[derive(Debug, PartialEq, Eq)]
enum Operation {
  Query,
  /// A mutation, with the fields it changes (`createTask`, `deleteTask`).
  Mutation(Vec<String>),
}

/// Why a document can't go to the app, in words for the agent.
fn refuse<T>(why: &str) -> Result<T, String> {
  Err(why.to_string())
}

/// Read the document's tokens, or why it isn't GraphQL.
fn tokens(doc: &str) -> Result<Vec<Token<'_>>, String> {
  let bytes = doc.as_bytes();
  let mut out = Vec::new();
  let mut i = 0;
  while i < bytes.len() {
    let c = bytes[i];
    match c {
      b' ' | b'\t' | b'\n' | b'\r' | b',' => i += 1,
      b'#' => {
        while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
          i += 1;
        }
      }
      b'"' if bytes[i..].starts_with(b"\"\"\"") => {
        i += 3;
        loop {
          if i >= bytes.len() {
            return Err("The query has a block string (\"\"\") that never ends.".into());
          }
          if bytes[i..].starts_with(b"\\\"\"\"") {
            i += 4;
          } else if bytes[i..].starts_with(b"\"\"\"") {
            i += 3;
            break;
          } else {
            i += 1;
          }
        }
        out.push(Token::Other);
      }
      b'"' => {
        i += 1;
        loop {
          match bytes.get(i) {
            None | Some(b'\n') | Some(b'\r') => return Err("The query has a string that never ends.".into()),
            Some(b'\\') => i += 2,
            Some(b'"') => {
              i += 1;
              break;
            }
            Some(_) => i += 1,
          }
        }
        out.push(Token::Other);
      }
      b'{' | b'(' | b'[' => {
        out.push(Token::Open(c as char));
        i += 1;
      }
      b'}' | b')' | b']' => {
        out.push(Token::Close(c as char));
        i += 1;
      }
      b'!' | b'$' | b'&' | b'=' | b'@' | b'|' => {
        out.push(Token::Other);
        i += 1;
      }
      b':' => {
        out.push(Token::Colon);
        i += 1;
      }
      b'.' if bytes[i..].starts_with(b"...") => {
        out.push(Token::Other);
        i += 3;
      }
      b'_' | b'a'..=b'z' | b'A'..=b'Z' => {
        let start = i;
        while i < bytes.len() && (bytes[i] == b'_' || bytes[i].is_ascii_alphanumeric()) {
          i += 1;
        }
        out.push(Token::Name(&doc[start..i]));
      }
      b'-' | b'0'..=b'9' => {
        i += 1;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'+' | b'-')) {
          i += 1;
        }
        out.push(Token::Other);
      }
      _ if bytes[i..].starts_with("\u{feff}".as_bytes()) => i += 3,
      _ => {
        let ch = doc.get(i..).and_then(|rest| rest.chars().next()).unwrap_or('?');
        return Err(format!("The query has a character GraphQL doesn't use: {ch:?}."));
      }
    }
  }
  Ok(out)
}

/// The one operation `document` holds, plus any fragments it uses, or why it
/// can't be sent. A mutation comes with the fields it selects at its top
/// level: what it changes.
fn operation(document: &str) -> Result<Operation, String> {
  if document.len() > MAX_DOCUMENT {
    return Err(format!("The document is longer than {MAX_DOCUMENT} characters. Ask for fewer fields or rows."));
  }
  let tokens = tokens(document)?;
  let mut depth: Vec<char> = Vec::new();
  let mut expecting = true;
  let mut operations = 0;
  let mut kind = Operation::Query;
  // Inside a mutation: the depth of its selection set, once it opens.
  let mut mutation_at: Option<usize> = None;
  let mut in_mutation = false;
  let mut fields = Vec::new();
  for (i, token) in tokens.iter().enumerate() {
    if depth.is_empty() && expecting {
      in_mutation = false;
      match token {
        Token::Open('{') | Token::Name("query") => operations += 1,
        Token::Name("mutation") => {
          operations += 1;
          kind = Operation::Mutation(Vec::new());
          in_mutation = true;
        }
        Token::Name("fragment") => {}
        Token::Name("subscription") => return refuse("A subscription can't be sent: send one query, or one mutation."),
        Token::Name(other) => return Err(format!("`{other}` isn't an operation. Send one GraphQL query or mutation.")),
        _ => return refuse("The document doesn't start like GraphQL. Send one query, such as `{ orders { items { id } } }`."),
      }
      expecting = false;
    }
    // A field at the top of the mutation's selection set: a name after `{`, a
    // field or an alias's colon, that isn't an alias itself. Fragment spreads
    // and directives follow `...` and `@`.
    if in_mutation && mutation_at == Some(depth.len()) {
      if let Token::Name(name) = token {
        let alias = tokens.get(i + 1) == Some(&Token::Colon);
        let after = i.checked_sub(1).and_then(|before| tokens.get(before));
        let placed = matches!(after, Some(Token::Open('{') | Token::Close(_) | Token::Name(_) | Token::Colon));
        if placed && !alias {
          fields.push(name.to_string());
        }
      }
    }
    match token {
      Token::Open(open) => {
        depth.push(*open);
        if in_mutation && mutation_at.is_none() && *open == '{' && depth.len() == 1 {
          mutation_at = Some(1);
        }
      }
      Token::Close(close) => {
        let expected = match depth.pop() {
          Some('{') => '}',
          Some('(') => ')',
          Some(_) => ']',
          None => return refuse("The document closes a bracket it never opened."),
        };
        if *close != expected {
          return refuse("The document's brackets don't match.");
        }
        if depth.is_empty() && *close == '}' {
          expecting = true;
          if in_mutation {
            mutation_at = None;
          }
        }
      }
      _ => {}
    }
  }
  if !depth.is_empty() || !expecting {
    return refuse("The document ends before its last selection does.");
  }
  match operations {
    0 => refuse("There's no query or mutation to send."),
    1 => Ok(match kind {
      Operation::Query => Operation::Query,
      Operation::Mutation(_) => Operation::Mutation(fields),
    }),
    _ => refuse(
      "Send one operation at a time: read several entities in one query with aliases, and make one change per call.",
    ),
  }
}

/// `Ok` when `document` is GraphQL with exactly one operation, a query (named,
/// or the `{ … }` shorthand), plus any fragments it uses. Else why not, for
/// the agent.
pub fn read_only(document: &str) -> Result<(), String> {
  match operation(document)? {
    Operation::Query => Ok(()),
    Operation::Mutation(_) => refuse(
      "This tool only reads, so a mutation can't be sent with it. To add, change or delete data, use \
       ask_change_app_data: the user approves the change first.",
    ),
  }
}

/// The fields `document` changes, when it's GraphQL with exactly one
/// operation, a mutation, plus any fragments it uses. Else why not.
pub fn one_change(document: &str) -> Result<Vec<String>, String> {
  match operation(document)? {
    Operation::Mutation(fields) if !fields.is_empty() => Ok(fields),
    Operation::Mutation(_) => Err("The mutation doesn't change anything: it selects no field.".into()),
    Operation::Query => Err("This is a query: read with ask_query_app, which needs no approval.".into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn queries_go_through() {
    for doc in [
      "{ orders { items { id total } } }",
      "query { orders(first: 5) { items { id } endCursor hasNextPage } }",
      "query Recent($n: Int = 5, $f: OrderFilterInput = { status: { eq: \"open\" } }) { orders(first: $n, filter: $f) { items { id } } }",
      "query { a: orders { items { id } } b: customers { items { name } } }",
      "fragment F on Order { id total }\nquery { orders { items { ...F } } }",
      "\u{feff}# the newest orders\n{ orders(orderBy: { createdAt: DESC }) { items { id } } }",
      "{ sales(filter: { region: { in: [\"West\", \"East\"] } }) { groupBy(fields: [region]) { fields { region } aggregations { total: sum(field: amount) } } } }",
      "{ notes(filter: { title: { contains: \"mutation { deleteAll }\" } }) { items { id } } }",
      "{ notes(filter: { body: { eq: \"\"\"line\n\\\"\"\" mutation \"\"\" } }) { items { id } } }",
      "{ mutation: orders { items { id } } }",
      "{ cafes: places(filter: { name: { eq: \"Café Noël 東京\" } }) { items { id } } }",
    ] {
      assert_eq!(read_only(doc), Ok(()), "{doc}");
    }
  }

  #[test]
  fn writes_are_refused_when_reading() {
    for doc in [
      "mutation { createOrder(item: { total: 1 }) { id } }",
      "mutation Delete { deleteOrder(id: 1) { id } }",
      "fragment F on Order { id } mutation { createOrder { ...F } }",
    ] {
      let refused = read_only(doc).unwrap_err();
      assert!(refused.contains("ask_change_app_data"), "{doc}: {refused}");
    }
    for doc in [
      "subscription { orderAdded { id } }",
      "query { orders { items { id } } }\nmutation { deleteOrder(id: 1) { id } }",
      "{ orders { items { id } } } mutation { x }",
    ] {
      assert!(read_only(doc).is_err(), "{doc}");
    }
  }

  #[test]
  fn a_change_is_one_mutation_and_names_what_it_changes() {
    assert_eq!(one_change("mutation { createTask(item: { title: \"Pick up the car\" }) { id title } }"), Ok(vec!["createTask".to_string()]));
    assert_eq!(
      one_change("mutation Done($id: ID!, $item: UpdateTaskInput = { done: true }) {\n  done: updateTask(id: $id, item: $item) { id }\n  removed: deleteTask(id: \"x\") @include(if: true) { id }\n}"),
      Ok(vec!["updateTask".to_string(), "deleteTask".to_string()])
    );
    assert_eq!(one_change("fragment F on Task { id }\nmutation { createTask(item: {}) { ...F } }"), Ok(vec!["createTask".to_string()]));
    assert!(one_change("{ tasks { items { id } } }").unwrap_err().contains("ask_query_app"));
    assert!(one_change("subscription { taskAdded { id } }").is_err());
    assert!(one_change("mutation { a { id } } mutation { b { id } }").unwrap_err().contains("one operation"));
    assert!(one_change("mutation { }").is_err());
  }

  #[test]
  fn what_isnt_one_query_is_refused() {
    for doc in [
      "",
      "   # nothing\n",
      "type Query { orders: [Order] }",
      "schema { query: Query }",
      "query",
      "query Q",
      "{ orders { items { id } }",
      "{ orders { items { id } } } }",
      "{ orders(first: 5] { id } }",
      "{ orders(filter: { title: { eq: \"open } }) { id } }",
      "{ orders { items { id } } } { customers { items { id } } }",
      "{ orders { items { id } } } \u{0}",
    ] {
      assert!(read_only(doc).is_err(), "{doc:?}");
    }
    assert!(read_only(&format!("{{ orders {{ items {{ {} }} }} }}", "id ".repeat(MAX_DOCUMENT))).is_err());
  }
}

//! A notebook's Python, read for the names and texts in it: its strings, what its
//! variables hold, and where a text goes. A variable holds what the code set it to
//! last, when that can only be in one place: a constant, each item of a loop's list,
//! or what its function is called with. Else it's made at run time.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;
use std::ops::Range;

use once_cell::sync::Lazy;
use regex::{Captures, Regex};

/// A part of the code.
pub type Span = Range<usize>;

/// When the code does something: where it says so, after where it calls the function
/// that's in, and so on.
pub type Moment = Vec<usize>;

/// Where an expression is that's made at run time.
const NOWHERE: Span = 0..0;
/// What stands in a text for what's made at run time.
pub const MADE: &str = "{";
/// The most texts a name is followed to, and the most they can hold together.
const MOST: usize = 200;
const LONGEST: usize = 500_000;
/// How far a name is followed, through others.
const FURTHEST: usize = 40;

static NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"[A-Za-z_]\w*").unwrap());
/// A string, by its number.
static STRING: Lazy<Regex> = Lazy::new(|| Regex::new(r#""(\d+)""#).unwrap());
/// A variable, or an entry of a dictionary it holds: `settings["12"]`.
static KEYED: Lazy<Regex> = Lazy::new(|| Regex::new(r#"^([A-Za-z_]\w*)((?:\s*\[\s*"\d+"\s*\])*)$"#).unwrap());
/// What an f-string has in braces: a name, with what leaves it as good as it is.
static HOLE: Lazy<Regex> = Lazy::new(|| {
  let keys = r#"(?:\[(?:'[^'\]]*'|"[^"\]]*")\])*"#;
  Regex::new(&format!(r"\{{\s*([A-Za-z_]\w*)({keys})((?:\.(?:strip|lower|upper)\(\))*)\s*\}}")).unwrap()
});

/// Where a text goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Goes {
  /// Spark runs it, on the app's lakehouses.
  Spark,
  /// Another database runs it.
  Elsewhere,
  /// It's shown or logged, or only a comment.
  Shown,
  /// The code doesn't say.
  Unknown,
}

/// Where what some code says goes next.
enum Flow {
  /// Into variables: what its statement sets.
  Kept(Vec<usize>),
  /// To a function of the notebook's own, as this parameter when that's known.
  Own(Span, Option<usize>),
  /// To another function, as its first argument or a later one.
  Call(Span, bool),
}

/// In which round of each loop, and in which call of each function, by where those are.
type When = Vec<(usize, usize)>;

/// What some code can be in each round of a loop, or in each call of a function.
type Rounds = Vec<Vec<Case<Span>>>;

/// Where the code says each name it sets, and the place that set it to what it
/// holds there, when there's one it can be.
type Uses = HashMap<String, Vec<(usize, Option<usize>)>>;

/// What some code can be, and when it's that.
#[derive(Clone, Debug)]
struct Case<T> {
  is: T,
  when: When,
}

impl<T> Case<T> {
  fn always(is: T) -> Vec<Case<T>> {
    vec![Case { is, when: Vec::new() }]
  }
}

/// What's been worked out so far.
#[derive(Debug)]
struct Known<K, V>(RefCell<HashMap<K, V>>);

impl<K, V> Default for Known<K, V> {
  fn default() -> Self {
    Known(RefCell::default())
  }
}

impl<K: Clone + Eq + Hash, V: Clone> Known<K, V> {
  /// What `work` gives for `key`, which it does once. Until it has, that's `meanwhile`:
  /// code can refer to itself.
  fn get(&self, key: K, meanwhile: V, work: impl FnOnce() -> V) -> V {
    if let Some(known) = self.0.borrow().get(&key) {
      return known.clone();
    }
    self.0.borrow_mut().insert(key.clone(), meanwhile);
    let worked = work();
    self.0.borrow_mut().insert(key, worked.clone());
    worked
  }
}

/// A string in the code.
#[derive(Debug, Default)]
struct Literal {
  text: String,
  /// It's an f-string: a name in braces is what that variable holds.
  format: bool,
}

/// A statement: a line, or more when a bracket is still open at its end.
#[derive(Clone, Debug, Default)]
struct Statement {
  at: Span,
  indent: usize,
  /// The one that introduces the block it's in: an `if`, a loop, a function….
  within: Option<usize>,
  /// The number of the one after the block it introduces.
  end: usize,
  /// It introduces a loop.
  repeats: bool,
  /// The function it's in, by its scope.
  scope: usize,
  /// The scope of the function or the class it defines.
  defines: Option<usize>,
  /// The places of the variables it sets.
  sets: Vec<usize>,
  /// The lists that loops in brackets go over in it, with the places of what each sets.
  loops: Vec<(Span, usize)>,
}

/// How a variable gets what it holds. The numbers lead to its part of it: `[1, 0]`
/// is the first of the second.
#[derive(Clone, Debug)]
enum Set {
  To(Span, Vec<usize>),
  /// It's each item of a list.
  Each(Span, Vec<usize>),
  /// It's the parameter of that number of a function, or this when it isn't passed.
  Passed(usize, usize, Option<Span>),
  /// It's that function.
  Function(usize),
  /// In a way that doesn't say what it holds.
  Somehow,
}

/// A place that sets a variable.
#[derive(Debug)]
struct Place {
  name: String,
  scope: usize,
  statement: usize,
  /// Where in the code it holds from.
  from: usize,
  /// It holds in the block that its statement introduces, as a loop's variable does.
  inside: bool,
  /// It's set whenever its statement runs, unlike in `if full: name = "orders"`.
  always: bool,
  how: Set,
  /// The code changes the list or the dictionary it holds.
  changed: bool,
}

/// A variable that a statement sets.
struct New {
  name: String,
  how: Set,
  from: usize,
  inside: bool,
  always: bool,
  /// It's known in these brackets only, as in `[t for t in tables]`.
  brackets: Option<Span>,
}

/// One of the notebook's own functions.
#[derive(Debug)]
struct Function {
  /// The place that sets its name, and its parameters'.
  place: usize,
  parameters: Vec<usize>,
  scope: usize,
}

/// Where some variables are known: everywhere, in a function, or in some brackets.
#[derive(Debug, Default)]
struct Scope {
  at: Span,
  /// A part of the brackets that doesn't know them yet: the list in
  /// `[name for name in name.split(",")]`.
  but: Span,
  /// The places that set each, in order.
  sets: HashMap<String, Vec<usize>>,
}

/// Where each bracket in some code opens and closes, and the one it's in.
#[derive(Debug, Default)]
pub struct Brackets(BTreeMap<usize, (Option<usize>, Option<usize>)>);

impl Brackets {
  pub fn of(text: &str) -> Brackets {
    let mut brackets = Brackets::default();
    let mut open = Vec::new();
    for (at, c) in text.char_indices() {
      brackets.next(at, c, &mut open);
    }
    brackets
  }

  /// Read the character `c` at `at`, in the brackets that are `open`.
  fn next(&mut self, at: usize, c: char, open: &mut Vec<usize>) {
    match c {
      '(' | '[' | '{' => {
        self.0.insert(at, (None, open.last().copied()));
        open.push(at);
      }
      ')' | ']' | '}' => {
        if let Some(bracket) = open.pop().and_then(|start| self.0.get_mut(&start)) {
          bracket.0 = Some(at);
        }
      }
      _ => {}
    }
  }

  /// Where the bracket that opens at `open` closes.
  pub fn close(&self, open: usize) -> Option<usize> {
    self.0.get(&open).and_then(|(close, _)| *close)
  }

  /// The brackets around `at` that open from `from` on.
  pub fn around(&self, at: usize, from: usize) -> Option<Span> {
    let mut bracket = self.0.range(from.min(at)..at).next_back().map(|(open, _)| *open);
    while let Some(open) = bracket.filter(|open| *open >= from) {
      let (close, outer) = self.0[&open];
      if let Some(close) = close.filter(|close| *close >= at) {
        return Some(open..close + 1);
      }
      bracket = outer;
    }
    None
  }
}

/// A notebook's Python: its cells' code, one after another, without comments,
/// and with each string as its number: `spark.table("0")`.
#[derive(Debug, Default)]
pub struct Python {
  code: String,
  strings: Vec<Literal>,
  brackets: Brackets,
  statements: Vec<Statement>,
  scopes: Vec<Scope>,
  /// The scopes that set each name.
  set_in: HashMap<String, Vec<usize>>,
  places: Vec<Place>,
  functions: Vec<Function>,
  /// The scopes of its classes, whose code runs where they're defined.
  classes: Vec<usize>,
  /// The ones that extend another, which can call their functions.
  extended: Vec<usize>,
  /// Where the code says the names it sets, which aren't uses of them.
  targets: Vec<Span>,
  /// Where it uses each, and the f-strings that say it in braces.
  uses: Uses,
  quoted: Uses,
  /// The functions that something calls, by their scopes.
  called: HashSet<usize>,
  /// What each method below that's called like it has found, and how far it's
  /// following names now.
  held: Known<usize, Vec<Case<Span>>>,
  variable: Known<(usize, Vec<String>), Vec<Case<Span>>>,
  pick: Known<(Span, Vec<usize>), Vec<Case<Span>>>,
  each: Known<(Span, Vec<usize>), Rounds>,
  said: Known<Span, Vec<Case<String>>>,
  place_goes: Known<usize, Goes>,
  first_use: Known<usize, Moment>,
  followed: Cell<usize>,
}

/* ---------------------------------- reading -------------------------------- */

impl Python {
  pub fn new() -> Python {
    let everywhere = Scope { at: 0..usize::MAX, ..Default::default() };
    Python { scopes: vec![everywhere], called: HashSet::from([0]), ..Default::default() }
  }

  /// Add a cell's code. Where it is in all of it. What a `parameters` cell sets,
  /// a run can set too.
  pub fn add(&mut self, text: &str, parameters: bool) -> Span {
    let (start, first) = (self.code.len(), self.statements.len());
    self.lex(text);
    let last = self.statements.len();
    let least = self.statements.get(first).map_or(0, |statement| statement.indent);
    // The statements whose blocks go on.
    let mut open: Vec<usize> = Vec::new();
    for n in first..last {
      let indent = self.statements[n].indent.saturating_sub(least);
      while let Some(block) = open.pop_if(|block| self.statements[*block].indent >= indent) {
        self.close(block, n, self.statements[n].at.start);
      }
      let within = open.last().copied();
      let outer = within.map(|block| &self.statements[block]);
      let scope = outer.map_or(0, |block| block.defines.unwrap_or(block.scope));
      self.statements[n] = Statement { indent, within, scope, end: last, ..self.statements[n].clone() };
      self.read(n, parameters);
      open.push(n);
    }
    for block in open {
      self.close(block, last, self.code.len());
    }
    start..self.code.len()
  }

  /// The block that the statement `block` introduces ends before the statement `n`, at `end`.
  fn close(&mut self, block: usize, n: usize, end: usize) {
    self.statements[block].end = n;
    if let Some(scope) = self.statements[block].defines {
      self.scopes[scope].at.end = end;
    }
  }

  /// Read a cell's code: its strings, brackets and statements.
  fn lex(&mut self, text: &str) {
    let chars: Vec<char> = text.chars().collect();
    let mut open: Vec<usize> = Vec::new();
    // Where the statement starts, and its line.
    let (mut start, mut line) = (self.code.len(), self.code.len());
    let mut i = 0;
    while i < chars.len() {
      match chars[i] {
        '#' => {
          while i < chars.len() && chars[i] != '\n' {
            i += 1;
          }
          continue;
        }
        // The next line goes on with this one.
        '\\' if chars.get(i + 1) == Some(&'\n') => {
          i += 2;
          continue;
        }
        '\'' | '"' => {
          let prefix = self.prefix();
          let (text, end) = read_string(&chars, i, prefix.contains('r'));
          if let Some(text) = text {
            self.push_string(text, prefix.contains('f'), start);
          }
          i = end;
          continue;
        }
        end @ ('\n' | ';') if open.is_empty() => {
          self.push_statement(start, line);
          start = self.code.len() + 1;
          if end == '\n' {
            line = start;
          }
        }
        c => self.brackets.next(self.code.len(), c, &mut open),
      }
      self.code.push(chars[i]);
      i += 1;
    }
    self.push_statement(start, line);
    self.code.push('\n');
  }

  fn push_statement(&mut self, start: usize, line: usize) {
    let at = start..self.code.len();
    if !self.code[at.clone()].trim().is_empty() {
      let indent = self.code[line..].chars().take_while(|c| *c == ' ' || *c == '\t').count();
      self.statements.push(Statement { at, indent, ..Default::default() });
    }
  }

  /// Take the prefix of the string that comes next off the code: `f`, `rb`….
  fn prefix(&mut self) -> String {
    let start = self.code.trim_end_matches(is_word).len();
    let prefix = self.code[start..].to_lowercase();
    if !matches!(prefix.as_str(), "r" | "u" | "b" | "f" | "br" | "rb" | "fr" | "rf") {
      return String::new();
    }
    self.code.truncate(start);
    prefix
  }

  /// Add a string, to the one before it when Python would: `"a" "b"`, `"a" + "b"`.
  /// `start` is where its statement starts.
  fn push_string(&mut self, text: String, format: bool, start: usize) {
    let before = self.code[start..].trim_end();
    let joined = before.strip_suffix('+').map_or(before, str::trim_end);
    let end = start + joined.len();
    match self.strings.last_mut().filter(|last| joined.ends_with('"') && last.format == format) {
      Some(last) => {
        self.code.truncate(end);
        last.text.push_str(&text);
      }
      None => {
        // What one says in braces isn't what the other does.
        if joined.ends_with('"') && joined.len() == before.len() {
          self.code.push('+');
        }
        self.strings.push(Literal { text, format });
        self.code.push_str(&format!("\"{}\"", self.strings.len() - 1));
      }
    }
  }

  /// Read what a statement sets.
  fn read(&mut self, n: usize, parameters: bool) {
    static DEF: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(?:async\s+)?def\s+(\w+)\s*\(").unwrap());
    static CLASS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*class\s+\w+\s*(?:\(\s*(\w+))?").unwrap());
    let Statement { at, scope, .. } = self.statements[n].clone();
    let defined = DEF.captures(&self.code[at.clone()]).map(|caps| {
      let name = caps.get(1).unwrap();
      (name.as_str().to_string(), at.start + name.start(), at.start + caps[0].len() - 1)
    });
    if let Some((name, named_at, open)) = defined {
      let close = self.brackets.close(open).unwrap_or(at.end);
      let body = self.until(close..at.end, b':') + 1;
      let inner = self.scope_at(body..usize::MAX);
      let function = self.functions.len();
      let how = Set::Function(function);
      let place = self.set(n, scope, New { name, how, from: at.end, inside: false, always: true, brackets: None });
      let mut places = Vec::new();
      let mut target = named_at..close;
      for (name, number, usual) in self.parameters(open + 1..close) {
        if let Some(usual) = &usual {
          self.targets.push(target.start..usual.start);
          target.start = usual.end;
        }
        let how = number.map_or(Set::Somehow, |number| Set::Passed(function, number, usual));
        places.push(self.set(n, inner, New { name, how, from: body, inside: true, always: true, brackets: None }));
      }
      self.functions.push(Function { place, parameters: places, scope: inner });
      self.targets.push(target);
      self.statements[n].defines = Some(inner);
      self.statements[n].sets.clear();
    } else if let Some(caps) = CLASS.captures(&self.code[at.clone()]) {
      let extends = caps.get(1).is_some_and(|other| other.as_str() != "object");
      let inner = self.scope_at(at.start..usize::MAX);
      self.classes.push(inner);
      self.extended.extend(extends.then_some(inner));
      self.statements[n].defines = Some(inner);
    }
    let scope = self.statements[n].defines.unwrap_or(scope);
    let (new, targets, repeats) = self.sets(&at);
    self.statements[n].repeats = repeats;
    self.targets.extend(targets);
    for mut new in new {
      let scope = new.brackets.clone().map_or(scope, |brackets| self.scope_at(brackets));
      if let (Some(_), Set::Each(list, _)) = (&new.brackets, &new.how) {
        if self.scopes[scope].but.is_empty() {
          self.scopes[scope].but = list.clone();
        }
      }
      if parameters {
        new.how = Set::Somehow;
      }
      self.set(n, scope, new);
    }
  }

  /// The variables the statement at `at` sets but a function's, where it says
  /// their names, and whether it introduces a loop.
  fn sets(&self, at: &Span) -> (Vec<New>, Vec<Span>, bool) {
    static HEAD: Lazy<Regex> = Lazy::new(|| {
      Regex::new(r"^\s*(?:async\s+)?(def|class|for|while|if|elif|else|with|try|except|finally)\b").unwrap()
    });
    static IN: Lazy<Regex> = Lazy::new(|| Regex::new(r"\bin\b").unwrap());
    static AS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\bas\s+(\([^()]*\)|\w+)").unwrap());
    static IMPORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)^\s*(?:from\s+[\w.]+\s+)?import\s+(.+)$").unwrap());
    static WITHIN: Lazy<Regex> =
      Lazy::new(|| Regex::new(r"\bfor\s+([\w\s,()*]+?)\s+in\b|\blambda\b([^:]*):|\b(\w+)\s*:=").unwrap());
    // Names, and no more than those: not `rows[n]`.
    static NAMES: Lazy<Regex> =
      Lazy::new(|| Regex::new(r"^[\s(\[*]*[A-Za-z_]\w*(?:[\s)\]]*,[\s(\[*]*[A-Za-z_]\w*)*[\s,)\]]*$").unwrap());
    let text = &self.code[at.clone()];
    let mut new = Vec::new();
    let mut targets = Vec::new();
    let mut add =
      |names: Vec<(String, Option<Vec<usize>>)>, how: &dyn Fn(Vec<usize>) -> Set, at: (usize, bool, bool)| {
        new.extend(names.into_iter().map(|(name, path)| New {
          name,
          how: path.map_or(Set::Somehow, how),
          from: at.0,
          inside: at.1,
          always: at.2,
          brackets: None,
        }))
      };
    let head = HEAD.captures(text).map(|caps| caps.get(1).unwrap());
    let word = head.map_or("", |head| head.as_str());
    // Where what it does starts: after what introduces it, as in `if full: name = "orders"`.
    let does = head.map_or(at.start, |_| (self.until(at.clone(), b':') + 1).min(at.end));
    let looped = head.filter(|_| word == "for").map(|head| {
      let names = at.start + head.end();
      let to =
        IN.find_iter(&self.code[names..does]).find(|to| self.brackets.around(names + to.start(), names).is_none());
      let to = to.map_or(does..does, |to| names + to.start()..names + to.end());
      let list = to.end..self.until(to.end..does, b':');
      add(self.names(names..to.start, Vec::new()), &|path| Set::Each(list.clone(), path), (does, true, true));
      targets.push(names..to.start);
      names
    });
    if matches!(word, "with" | "except") {
      for caps in AS.captures_iter(&self.code[at.start..does]) {
        let names = caps.get(1).unwrap();
        let names = at.start + names.start()..at.start + names.end();
        add(self.names(names.clone(), vec![0]), &|_| Set::Somehow, (does, false, true));
        targets.push(names);
      }
    }
    if let Some(names) = IMPORT.captures(text).and_then(|caps| caps.get(1)) {
      let names = at.start + names.start()..at.start + names.end();
      let names = self.inside(&names).map_or(names, |(_, names)| names);
      for name in self.parts(names, b',') {
        // `import pandas as pd`, `import os.path`.
        let name = self.code[name].split_whitespace().last().and_then(|name| NAME.find(name));
        let name = name.map(|name| (name.as_str().to_string(), None));
        add(name.into_iter().collect(), &|_| Set::Somehow, (at.end, false, true));
      }
      targets.push(at.clone());
    }
    // `a = b = "orders"`.
    let mut start = does;
    let mut given: Vec<Span> = Vec::new();
    while let Some((end, value, added)) = self.assigned(start..at.end) {
      let names = start..self.until(start..end, b':');
      let plain = NAMES.is_match(&self.code[names.clone()]);
      if added {
        // What it held goes on in what it holds now, so the name is used here too.
        let names = if plain { self.names(names, Vec::new()) } else { Vec::new() };
        add(names, &|_| Set::Somehow, (at.end, false, word.is_empty()));
        break;
      }
      given.extend(plain.then_some(names));
      start = value;
    }
    for names in given {
      add(
        self.names(names.clone(), Vec::new()),
        &|path| Set::To(start..at.end, path),
        (at.end, false, word.is_empty()),
      );
      targets.push(names);
    }
    for caps in WITHIN.captures_iter(text) {
      let whole = at.start + caps.get(0).unwrap().start();
      let brackets = self.brackets.around(whole, at.start);
      if let Some(names) = caps.get(1) {
        if looped == Some(whole + "for".len()) {
          continue;
        }
        let names = at.start + names.start()..at.start + names.end();
        let end = brackets.clone().map_or(at.end, |brackets| brackets.end - 1);
        let list = self.list((at.start + caps.get(0).unwrap().end()).min(end)..end);
        for (name, path) in self.names(names.clone(), Vec::new()) {
          let how = path.map_or(Set::Somehow, |path| Set::Each(list.clone(), path));
          let brackets = brackets.clone().or(Some(at.clone()));
          new.push(New { name, how, from: list.end, inside: true, always: true, brackets });
        }
        targets.push(names);
      } else if let Some(names) = caps.get(2) {
        let names = at.start + names.start()..at.start + names.end();
        for name in NAME.find_iter(&self.code[names.clone()]) {
          let (name, brackets) = (name.as_str().to_string(), brackets.clone().or(Some(at.clone())));
          new.push(New { name, how: Set::Somehow, from: names.end, inside: true, always: true, brackets });
        }
        targets.push(names);
      } else if let Some(name) = caps.get(3) {
        let name = name.as_str().to_string();
        new.push(New { name, how: Set::Somehow, from: at.end, inside: false, always: false, brackets: None });
      }
    }
    (new, targets, matches!(word, "for" | "while"))
  }

  /// The assignment at `at`: where what it sets ends, where the value starts, and
  /// whether that's added to what was there.
  fn assigned(&self, at: Span) -> Option<(usize, usize, bool)> {
    let code = self.code.as_bytes();
    let is = self.until(at.clone(), b'=');
    if is >= at.end || code.get(is + 1) == Some(&b'=') || is == at.start {
      return None;
    }
    let set = self.code[at.start..is].trim_end_matches(['+', '-', '*', '/', '%', '@', '&', '|', '^']);
    let compared = set.ends_with(['=', '!', '<', '>', ':']);
    (!compared).then(|| (at.start + set.len(), is + 1, at.start + set.len() < is))
  }

  /// The variables that `at` names, and the way to each one's part of what they're
  /// given: `a, (b, c)`. None for one that gets the rest, or something else.
  fn names(&self, at: Span, path: Vec<usize>) -> Vec<(String, Option<Vec<usize>>)> {
    let at = self.trimmed(&at);
    let text = &self.code[at.clone()];
    if NAME.find(text).is_some_and(|name| name.len() == text.len()) {
      return vec![(text.to_string(), Some(path))];
    }
    let inner = self.inside(&at).map_or(at.clone(), |(_, inner)| inner);
    let parts = self.parts(inner.clone(), b',');
    if path.len() > 4 || (parts.len() < 2 && inner == at) {
      return NAME.find_iter(text).map(|name| (name.as_str().to_string(), None)).collect();
    }
    let mut starred = false;
    let mut names = Vec::new();
    for (n, part) in parts.into_iter().enumerate() {
      starred |= self.code[part.clone()].trim_start().starts_with('*');
      let part = self.names(part, [&path[..], &[n]].concat());
      names.extend(part.into_iter().map(|(name, path)| (name, path.filter(|_| !starred))));
    }
    names
  }

  /// The parameters at `at` of a function, each with its number and what it is when
  /// it isn't passed. The ones that get the rest have no number.
  fn parameters(&self, at: Span) -> Vec<(String, Option<usize>, Option<Span>)> {
    static PARAMETER: Lazy<Regex> =
      Lazy::new(|| Regex::new(r"(?s)^\s*(\**)([A-Za-z_]\w*)\s*(?::[^=]*)?(?:=(.*))?$").unwrap());
    let parts = self.parts(at, b',').into_iter().enumerate();
    parts
      .filter_map(|(n, part)| {
        let caps = PARAMETER.captures(&self.code[part.clone()])?;
        let usual = caps.get(3).map(|usual| part.start + usual.start()..part.start + usual.end());
        Some((caps[2].to_string(), caps[1].is_empty().then_some(n), usual))
      })
      .collect()
  }

  /// The list that a loop in brackets goes over, in the part of the code at `at`: up
  /// to its `if`, or another loop.
  fn list(&self, at: Span) -> Span {
    static END: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b(?:if|for|async)\b").unwrap());
    let ends = END.find_iter(&self.code[at.clone()]).map(|end| at.start + end.start());
    let end = ends.into_iter().find(|end| self.brackets.around(*end, at.start).is_none());
    at.start..end.unwrap_or(at.end)
  }

  /// The number of the scope at `at`.
  fn scope_at(&mut self, at: Span) -> usize {
    // Brackets can have more than one loop; they're the last ones that were read.
    let last = self.scopes.len() - 1;
    if let Some(back) = self.scopes.iter().skip(1).rev().take(20).position(|scope| scope.at == at) {
      return last - back;
    }
    self.scopes.push(Scope { at, ..Default::default() });
    last + 1
  }

  /// Note that a statement sets a variable. The number of the place.
  fn set(&mut self, statement: usize, scope: usize, new: New) -> usize {
    let place = self.places.len();
    let New { name, how, from, inside, always, brackets } = new;
    let set_in = self.set_in.entry(name.clone()).or_default();
    if set_in.last() != Some(&scope) && !set_in.contains(&scope) {
      set_in.push(scope);
    }
    self.scopes[scope].sets.entry(name.clone()).or_default().push(place);
    match &how {
      _ if brackets.is_none() => self.statements[statement].sets.push(place),
      Set::Each(list, _) => self.statements[statement].loops.push((list.clone(), place)),
      _ => {}
    }
    self.places.push(Place { name, scope, statement, from, inside, always, how, changed: false });
    place
  }

  /// Work out where each name is used, once all the cells are added.
  pub fn finish(&mut self) {
    static CHANGE: Lazy<Regex> = Lazy::new(|| {
      Regex::new(
        r"([A-Za-z_]\w*)\s*((?:\[[^\[\]\n]*\]\s*)*)(?:\.\s*(?:append|extend|insert|update|add|remove|discard|pop|popitem|clear|setdefault)\s*\(|\[[^=\n]*\]\s*[-+*/|&]?=(?:[^=]|$))|\b(?:global|nonlocal|del)\s+([^\n;]*)",
      )
      .unwrap()
    });
    let mut words: HashMap<String, Vec<usize>> = HashMap::new();
    let starts = NAME.find_iter(&self.code).filter(|word| !self.code[..word.start()].ends_with(is_word));
    for word in starts.filter(|word| self.set_in.contains_key(word.as_str())) {
      words.entry(word.as_str().to_string()).or_default().push(word.start());
    }
    // One can be in another: `def save(key=lambda row: row.id)`.
    let mut targets = std::mem::take(&mut self.targets);
    targets.sort_by_key(|at| at.start);
    for at in targets {
      match self.targets.last_mut().filter(|last| last.end >= at.start) {
        Some(last) => last.end = last.end.max(at.end),
        None => self.targets.push(at),
      }
    }
    static BRACES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\{[^{}]*\}").unwrap());
    let mut quoted = Uses::new();
    for caps in STRING.captures_iter(&self.code) {
      let string = caps[1].parse::<usize>().ok().and_then(|number| self.strings.get(number));
      let Some(string) = string.filter(|string| string.format) else { continue };
      let names = BRACES.find_iter(&string.text).flat_map(|braces| NAME.find_iter(braces.as_str()));
      let at = caps.get(0).unwrap().start();
      for name in names.map(|name| name.as_str()).filter(|name| self.set_in.contains_key(*name)) {
        quoted.entry(name.to_string()).or_default().push((at, self.set_by(name, at)));
      }
    }
    self.quoted = quoted;
    let mut uses = Uses::new();
    for (name, all) in &words {
      let own = all.iter().copied().filter(|at| self.is_use(name, *at));
      uses.insert(name.clone(), own.map(|at| (at, self.set_by(name, at))).collect::<Vec<_>>());
    }
    self.uses = uses;
    // The places whose lists and dictionaries it changes, or what's in those.
    let mut changed: Vec<(usize, bool)> = Vec::new();
    for caps in CHANGE.captures_iter(&self.code) {
      if let Some(name) = caps.get(1).filter(|name| self.is_use(name.as_str(), name.start())) {
        let places = self.can_be_set_by(name.as_str(), name.start());
        changed.extend(places.into_iter().map(|place| (place, !caps[2].is_empty())));
      }
      for name in caps.get(3).into_iter().flat_map(|names| NAME.find_iter(names.as_str())) {
        let scopes = self.set_in.get(name.as_str()).into_iter().flatten();
        let places = scopes.flat_map(|scope| self.scopes[*scope].sets[name.as_str()].iter().copied());
        changed.extend(places.map(|place| (place, false)));
      }
    }
    self.called = self.find_called(&words);
    let mut seen = HashSet::new();
    while let Some((place, inside)) = changed.pop() {
      if seen.insert((place, inside)) {
        self.places[place].changed = true;
        changed.extend(self.shared(place, inside));
      }
    }
  }

  /// The places whose list or dictionary changes with the one that `place` sets: `names`
  /// in `tables = names`, `for table in names` and `save(names)`. When it's something
  /// `inside` that changes, also in `tables = [names]`.
  fn shared(&self, place: usize, inside: bool) -> Vec<(usize, bool)> {
    let Place { name, how, .. } = &self.places[place];
    let same = |at: &Span| KEYED.is_match(&self.code[self.bare(at)]);
    let (of, inside) = match how {
      Set::To(value, path) if !path.is_empty() || same(value) => (vec![value.clone()], inside),
      Set::To(value, _) if inside => (vec![value.clone()], false),
      Set::Each(list, _) => (vec![list.clone()], true),
      Set::Passed(function, number, usual) => {
        let passed = self.passed(*function, *number, name, usual.as_ref());
        (passed.into_iter().flatten().filter(same).collect(), inside)
      }
      _ => return Vec::new(),
    };
    let names = |at: &Span| {
      let start = at.start;
      NAME.find_iter(&self.code[at.clone()]).map(move |name| (name.as_str(), start + name.start()))
    };
    let names = of.iter().flat_map(names).filter(|(name, at)| self.is_use(name, *at));
    names.flat_map(|(name, at)| self.can_be_set_by(name, at)).map(|place| (place, inside)).collect()
  }

  /// Whether the code uses the variable `name` at `at`: it isn't where it's set,
  /// something's own (`df.name`), or what an argument is called (`save(name=…)`).
  fn is_use(&self, name: &str, at: usize) -> bool {
    let next = self.code[at + name.len()..].trim_start_matches(' ');
    let named = next.starts_with('=') && !next.starts_with("==");
    !self.is_target(at) && !named && !self.code[..at].trim_end_matches(' ').ends_with('.')
  }

  /// Whether the name at `at` is the one that a function is defined with.
  fn is_defined(&self, at: usize) -> bool {
    self.code[..at].trim_end().ends_with("def")
  }

  /// The scope of the function that the code at `at` is in, also on the line that defines it.
  fn within(&self, at: usize) -> usize {
    let Some(statement) = self.statements.get(self.number(at)) else { return 0 };
    let defines = statement.defines.filter(|scope| self.scopes[*scope].at.contains(&at));
    defines.unwrap_or(statement.scope)
  }

  /// Whether the code sets a name at `at`.
  fn is_target(&self, at: usize) -> bool {
    let target = self.targets.partition_point(|target| target.end <= at);
    self.targets.get(target).is_some_and(|target| target.contains(&at))
  }

  /// The scopes of the functions that something calls: from code that runs, by a
  /// name in a string, or in a way of Python's own.
  fn find_called(&self, words: &HashMap<String, Vec<usize>>) -> HashSet<usize> {
    // These call a function by a name that can be made at run time.
    static BY_NAME: Lazy<Regex> =
      Lazy::new(|| Regex::new(r"\b(?:globals|locals|vars|getattr|eval|exec)\s*\(").unwrap());
    if BY_NAME.is_match(&self.code) {
      return (0..self.scopes.len()).collect();
    }
    let mut called: HashSet<usize> = self.classes.iter().copied().chain([0]).collect();
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (n, function) in self.functions.iter().enumerate() {
      by_name.entry(self.places[function.place].name.as_str()).or_default().push(n);
    }
    let quoted = self.strings.iter().flat_map(|string| NAME.find_iter(&string.text)).map(|word| word.as_str());
    let quoted: HashSet<&str> = quoted.filter(|word| by_name.contains_key(word)).collect();
    // The functions that each function's code names.
    let mut named: HashMap<usize, Vec<usize>> = HashMap::new();
    for (name, functions) in &by_name {
      let uses: HashMap<usize, Option<usize>> = self.uses.get(*name).into_iter().flatten().copied().collect();
      for at in words.get(*name).into_iter().flatten().copied().filter(|at| !self.is_defined(*at)) {
        let from = self.within(at);
        let by = uses.get(&at).copied().flatten();
        let can_be = |n: &&usize| {
          let place = self.functions[**n].place;
          by.is_none_or(|by| by == place) && !self.statements[self.places[place].statement].at.contains(&at)
        };
        named.entry(from).or_default().extend(functions.iter().filter(can_be));
      }
    }
    let mut next: Vec<usize> = called.iter().flat_map(|scope| named.get(scope)).flatten().copied().collect();
    next.extend(self.functions.iter().enumerate().filter_map(|(n, function)| {
      let statement = self.places[function.place].statement;
      let decorated = statement
        .checked_sub(1)
        .is_some_and(|before| self.code[self.statements[before].at.clone()].trim_start().starts_with('@'));
      let Place { name, scope, .. } = &self.places[function.place];
      let extends = self.extended.contains(scope);
      (decorated || extends || name.starts_with("__") || quoted.contains(name.as_str())).then_some(n)
    }));
    while let Some(function) = next.pop() {
      let scope = self.functions[function].scope;
      if called.insert(scope) {
        next.extend(named.get(&scope).into_iter().flatten());
      }
    }
    called
  }
}

/* ---------------------------------- asking --------------------------------- */

impl Python {
  pub fn code(&self) -> &str {
    &self.code
  }

  /// The statement at `at`.
  pub fn statement(&self, at: usize) -> Span {
    self.statements.get(self.number(at)).map_or(at..at, |statement| statement.at.clone())
  }

  /// Whether the code at `at` runs: not in a function that nothing calls.
  pub fn runs(&self, at: usize) -> bool {
    self.called.contains(&self.within(at))
  }

  /// The strings at `at`, and where each goes.
  pub fn strings(&self, at: &Span) -> Vec<(usize, Goes)> {
    let strings = STRING.find_iter(&self.code[at.clone()]).map(|string| at.start + string.start());
    strings
      .map(|at| {
        // A docstring is a statement of its own.
        let alone = self.code[self.statement(at).start..at].trim().is_empty();
        (at, if alone { Goes::Shown } else { self.goes(at) })
      })
      .collect()
  }

  /// The texts the expression at `at` can be, with a `{` for what's made at run time.
  pub fn texts(&self, at: &Span) -> Vec<String> {
    distinct(self.said(at))
  }

  /// The texts that the string at `at` makes, with what's added to it.
  pub fn text(&self, at: usize) -> Vec<String> {
    let texts = distinct(self.joined(at).0);
    let list = self.brackets.around(at, self.statement(at).start);
    // More comes after it in `" ".join(["DROP TABLE", name])`.
    let more = list.is_some_and(|list| self.code[..list.start].ends_with(".join("));
    texts.into_iter().map(|text| if more { text + " " } else { text }).collect()
  }

  /// The texts that the f-string at `at` quotes: what a variable holds, when it starts
  /// with that and goes on as a message does (`f"{query}: {error}"`), not as SQL.
  pub fn quotes(&self, at: usize) -> Vec<String> {
    static MORE_SQL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(?:$|;|--|[A-Z]{2,}\b)").unwrap());
    let number = STRING.captures(&self.code[at..]).and_then(|caps| caps[1].parse::<usize>().ok());
    let string = number.and_then(|number| self.strings.get(number)).filter(|string| string.format);
    let first = string.and_then(|string| {
      let hole = |caps: &Captures| caps.get(0).unwrap().range();
      HOLE.captures(&string.text).filter(|caps| {
        string.text[..hole(caps).start].trim().is_empty() && !MORE_SQL.is_match(&string.text[hole(caps).end..])
      })
    });
    first.map_or_else(Vec::new, |caps| distinct(self.hole(&caps, at)))
  }

  /// When the code first runs what it says at `at`.
  pub fn runs_at(&self, at: usize) -> Moment {
    let scope = self.within(at);
    let function = self.functions.iter().find(|function| function.scope == scope);
    let mut when = function.map(|function| self.first_use(function.place)).unwrap_or_default();
    when.push(at);
    when
  }

  /// When the code first uses the text at `at`, through the variables it's kept in.
  pub fn used_at(&self, at: usize) -> Moment {
    match self.flow(at) {
      Flow::Kept(places) => places.into_iter().map(|place| self.first_use(place)).min(),
      _ => None,
    }
    .unwrap_or_else(|| self.runs_at(at))
  }

  /// The arguments of the call whose bracket opens just before `at`, each with
  /// its name when the code gives it (`*` for a list of them).
  pub fn arguments(&self, at: usize) -> Vec<(&str, Span)> {
    static NAMED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(?:([A-Za-z_]\w*)\s*(=)(?:[^=]|$)|(\*)\**)").unwrap());
    let Some(close) = self.brackets.close(at - 1) else { return Vec::new() };
    let parts = self.parts(at..close, b',').into_iter();
    parts
      .map(|part| {
        let caps = NAMED.captures(&self.code[part.clone()]);
        match caps.as_ref().and_then(|caps| caps.get(1).zip(caps.get(2))) {
          Some((name, is)) => (name.as_str(), part.start + is.end()..part.end),
          None if caps.is_some() => ("*", part),
          None => ("", part),
        }
      })
      .collect()
  }

  /// Whether the function called `name` at `at` is one of the notebook's own, or
  /// it's defined there.
  pub fn is_own(&self, name: &str, at: usize) -> bool {
    let before = &self.code[..at];
    if before.ends_with('.') {
      let mut own = self.functions.iter().map(|function| &self.places[function.place].name);
      return before.ends_with("self.") && own.any(|own| own == name);
    }
    let own = |place: usize| matches!(self.places[place].how, Set::Function(_));
    self.is_defined(at) || self.can_be_set_by(name, at).into_iter().any(own)
  }

  /// Where the call goes on whose bracket opens just before `at`.
  pub fn after(&self, at: usize) -> usize {
    self.brackets.close(at - 1).map_or(self.code.len(), |close| close + 1)
  }

  /// Where the code uses what it says at `at`, through the variables it's kept in
  /// and the notebook's own functions it's passed to, as long as `whole` says that
  /// what follows it leaves it as it is.
  pub fn followed(&self, at: usize, whole: impl Fn(&str) -> bool) -> Vec<Span> {
    let mut found: Vec<Span> = Vec::new();
    let mut seen = HashSet::new();
    let mut next = vec![at];
    while let Some(at) = next.pop() {
      let places = match self.flow(at) {
        Flow::Kept(places) => places,
        Flow::Own(_, parameter) => parameter.into_iter().collect(),
        Flow::Call(..) => Vec::new(),
      };
      for place in places.into_iter().filter(|place| seen.insert(*place)).collect::<Vec<_>>() {
        for at in self.uses_of(place) {
          let end = at + self.places[place].name.len();
          found.push(at..end);
          if whole(&self.code[end..]) {
            next.push(at);
          }
        }
      }
    }
    found
  }
}

/* ------------------------------- what's set where ------------------------------- */

impl Python {
  /// The number of the statement at `at`.
  fn number(&self, at: usize) -> usize {
    self.statements.partition_point(|statement| statement.at.end <= at)
  }

  /// The scope that sets `name`, where the code says it at `at`.
  fn scope(&self, name: &str, at: usize) -> Option<usize> {
    let known = |scope: &Scope| scope.at.contains(&at) && !scope.but.contains(&at);
    let scopes = self.set_in.get(name)?.iter().filter(|scope| known(&self.scopes[**scope]));
    scopes.min_by_key(|scope| self.scopes[**scope].at.len()).copied()
  }

  /// A statement, and the ones that introduce the blocks it's in, from the inside out.
  fn blocks(&self, statement: usize) -> impl Iterator<Item = usize> + '_ {
    std::iter::successors(Some(statement), |block| self.statements[*block].within)
  }

  /// The place that set `name` to what it holds where the code says it at `at`,
  /// when there's one it can be.
  fn set_by(&self, name: &str, at: usize) -> Option<usize> {
    let scope = self.scope(name, at)?;
    let places = &self.scopes[scope].sets[name];
    let here = self.number(at);
    // One place, unless it's in a loop that's over: that leaves its last round's.
    let only = || {
      let place = *places.first().filter(|_| places.len() == 1)?;
      let over = |block: usize| self.statements[block].repeats && !self.blocks(here).any(|outer| outer == block);
      (!self.blocks(self.places[place].statement).any(over)).then_some(place)
    };
    if self.within(at) != scope {
      // It's known in brackets of its own, or it's from outside the function.
      return only();
    }
    let Some(last) = places.partition_point(|place| self.places[*place].from <= at).checked_sub(1) else {
      return only();
    };
    let place = &self.places[places[last]];
    for block in self.blocks(here) {
      if place.inside && block == place.statement {
        return Some(places[last]);
      }
      // A later round of a loop can find what an earlier one set.
      let statement = &self.statements[block];
      let again = |other: &usize| {
        let Place { statement: set, inside, .. } = self.places[*other];
        *other != places[last] && (block..statement.end).contains(&set) && !(inside && set == block)
      };
      if statement.repeats && places.iter().any(again) {
        return None;
      }
      if !place.inside && place.always && statement.within == self.statements[place.statement].within {
        return Some(places[last]);
      }
    }
    only()
  }

  /// The places that can have set `name` to what it holds where the code says it at `at`.
  fn can_be_set_by(&self, name: &str, at: usize) -> Vec<usize> {
    let all = || self.scope(name, at).map(|scope| self.scopes[scope].sets[name].clone()).unwrap_or_default();
    self.set_by(name, at).map_or_else(all, |place| vec![place])
  }

  /// Where code that runs uses what `place` sets, or may.
  fn uses_of(&self, place: usize) -> Vec<usize> {
    self.of(&self.uses, place)
  }

  /// When the code first calls the function, or uses the variable, that `place` sets:
  /// at the very end when it doesn't say.
  fn first_use(&self, place: usize) -> Moment {
    let end = || vec![usize::MAX];
    let Place { name, scope, how, .. } = &self.places[place];
    let function = matches!(how, Set::Function(_));
    let uses = || -> Vec<usize> {
      if function && self.classes.contains(scope) {
        let call = format!(".{name}(");
        let calls = self.code.match_indices(&call).map(|(at, _)| at + 1);
        return calls.filter(|at| self.runs(*at)).collect();
      }
      [&self.uses, &self.quoted].into_iter().flat_map(|uses| self.of(uses, place)).collect()
    };
    let first = |at: usize| if function { self.runs_at(at) } else { self.used_at(at) };
    self.first_use.get(place, end(), || {
      let first = self.follow(|| uses().into_iter().map(first).collect());
      first.and_then(|first| first.into_iter().min()).unwrap_or_else(end)
    })
  }

  /// The ones of `uses` that are of what `place` sets, or may be, in code that runs.
  fn of(&self, uses: &Uses, place: usize) -> Vec<usize> {
    let Place { name, scope, .. } = &self.places[place];
    let uses = uses.get(name).into_iter().flatten().filter(|(at, by)| match by {
      Some(by) => *by == place,
      None => self.scope(name, *at) == Some(*scope),
    });
    uses.map(|(at, _)| *at).filter(|at| self.runs(*at)).collect()
  }
}

/* ------------------------------ what a variable holds ------------------------------ */

impl Python {
  /// Follow something one step further, unless that's too far.
  fn follow<T>(&self, further: impl FnOnce() -> Vec<T>) -> Option<Vec<T>> {
    let followed = self.followed.get();
    if followed == FURTHEST {
      return None;
    }
    self.followed.set(followed + 1);
    let found = further();
    self.followed.set(followed);
    Some(found)
  }

  /// What the variable that `place` sets can hold.
  fn held(&self, place: usize) -> Vec<Case<Span>> {
    let Place { how, changed, .. } = &self.places[place];
    let held = || match how {
      _ if *changed => Vec::new(),
      Set::To(value, path) => self.pick(value, path),
      Set::Each(list, path) => numbered(list.start, self.each(list, path)),
      Set::Passed(function, number, usual) => {
        let at = self.places[self.functions[*function].place].from;
        numbered(at, self.given(*function, *number, &self.places[place].name, usual.as_ref()))
      }
      Set::Function(_) | Set::Somehow => Vec::new(),
    };
    self.held.get(place, Case::always(NOWHERE), || few(self.follow(held).unwrap_or_default()))
  }

  /// The expressions the one at `at` can be, going by what a variable holds.
  fn values(&self, at: &Span) -> Vec<Case<Span>> {
    let at = self.bare(at);
    match KEYED.captures(&self.code[at.clone()]) {
      Some(caps) => self.variable(&caps[1], &self.keys(&caps[2]), at.start),
      None => Case::always(at),
    }
  }

  /// The texts in `["name"]["key"]`.
  fn keys(&self, code: &str) -> Vec<&str> {
    let numbers = STRING.captures_iter(code).filter_map(|caps| caps[1].parse::<usize>().ok());
    numbers.filter_map(|number| self.strings.get(number)).map(|string| string.text.as_str()).collect()
  }

  /// What the variable `name` can hold, or have for `keys`, where the code says it
  /// at `at`.
  fn variable(&self, name: &str, keys: &[&str], at: usize) -> Vec<Case<Span>> {
    let Some(place) = self.set_by(name, at) else { return Case::always(NOWHERE) };
    if keys.is_empty() {
      return self.held(place);
    }
    let entries = || {
      keys.iter().fold(self.held(place), |held, key| {
        few(held.iter().flat_map(|value| then(&value.when, self.entry(&value.is, key))).collect())
      })
    };
    let keys = keys.iter().map(|key| key.to_string()).collect();
    self.variable.get((place, keys), Case::always(NOWHERE), || few(self.follow(entries).unwrap_or_default()))
  }

  /// What the dictionary at `at` has for `key`.
  fn entry(&self, at: &Span, key: &str) -> Vec<Case<Span>> {
    let Some(('{', inner)) = self.inside(at) else { return Case::always(NOWHERE) };
    let pairs = self.parts(inner, b',').into_iter().map(|pair| self.parts(pair, b':'));
    let found = pairs.filter(|pair| pair.len() == 2 && self.texts(&pair[0]) == [key]).last();
    found.map_or_else(|| Case::always(NOWHERE), |pair| self.values(&pair[1]))
  }

  /// What the part of what's at `at` can be that `path` leads to.
  fn pick(&self, at: &Span, path: &[usize]) -> Vec<Case<Span>> {
    let Some((n, further)) = path.split_first() else { return self.values(at) };
    self.pick.get((at.clone(), path.to_vec()), Case::always(NOWHERE), || {
      let several = self.parts(at.clone(), b',').len() > 1;
      let values = if several { Case::always(at.clone()) } else { self.values(at) };
      let part = |value: Case<Span>| {
        let inner = self.inside(&value.is).filter(|(bracket, _)| *bracket != '{').map(|(_, inner)| inner);
        let inner = inner.or_else(|| several.then(|| value.is.clone()));
        let part = inner.and_then(|inner| self.parts(inner, b',').into_iter().nth(*n));
        then(&value.when, part.map_or_else(|| Case::always(NOWHERE), |part| self.pick(&part, further)))
      };
      few(values.into_iter().flat_map(part).collect())
    })
  }

  /// What each item of the list at `at` can be, or its part that `path` leads to.
  fn each(&self, at: &Span, path: &[usize]) -> Rounds {
    self.each.get((at.clone(), path.to_vec()), vec![Case::always(NOWHERE)], || self.items(at, path))
  }

  fn items(&self, at: &Span, path: &[usize]) -> Rounds {
    static OF: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(enumerate|sorted|reversed|list|tuple|set)\s*\(").unwrap());
    static VIEW: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.\s*(items|keys|values)\s*\(\s*\)$").unwrap());
    let unknown = || vec![Case::always(NOWHERE)];
    let further = |list: &Span, path: &[usize]| self.follow(|| self.each(list, path)).unwrap_or_else(unknown);
    let at = self.bare(at);
    let text = &self.code[at.clone()];
    let mut items = Vec::new();
    let lists = self.parts(at.clone(), b'+');
    if lists.len() > 1 {
      for list in &lists {
        items.extend(further(list, path));
        if items.len() > MOST {
          return unknown();
        }
      }
      return items;
    }
    if let Some(caps) = OF.captures(text) {
      let open = at.start + caps[0].len() - 1;
      let path = if &caps[1] == "enumerate" { path.strip_prefix(&[1]) } else { Some(path) };
      let list = self.parts(open + 1..at.end - 1, b',').into_iter().next();
      return match (path, list) {
        (Some(path), Some(list)) if self.brackets.close(open) == Some(at.end - 1) => further(&list, path),
        _ => unknown(),
      };
    }
    // Of a dictionary, a loop has the keys unless it says otherwise.
    let view = VIEW.captures(text);
    let list = at.start..view.as_ref().map_or(at.end, |view| at.start + view.get(0).unwrap().start());
    let of = view.as_ref().map_or("", |view| view.get(1).unwrap().as_str());
    for list in self.values(&list) {
      let Some((bracket, inner)) = self.inside(&list.is) else {
        items.push(then(&list.when, Case::always(NOWHERE)));
        continue;
      };
      for item in self.parts(inner, b',') {
        if items.len() > MOST {
          return unknown();
        }
        if self.code[item.clone()].trim_start().starts_with('*') {
          let more = item.start + self.code[item.clone()].find('*').unwrap_or_default() + 1..item.end;
          items.extend(further(&more, path).into_iter().map(|item| then(&list.when, item)));
          continue;
        }
        let pair = self.parts(item.clone(), b':');
        let (item, path) = match (of, path) {
          ("items", [n @ 0..=1, path @ ..]) if pair.len() == 2 => (pair.get(*n), path),
          ("values", path) if pair.len() == 2 => (pair.get(1), path),
          ("" | "keys", path) if bracket == '{' => (pair.first(), path),
          ("", path) => (Some(&item), path),
          _ => (None, path),
        };
        items.push(then(&list.when, item.map_or_else(|| Case::always(NOWHERE), |item| self.pick(item, path))));
      }
    }
    items
  }

  /// What each call of a function of the notebook's own gives its parameter `name`,
  /// of that number.
  fn given(&self, function: usize, number: usize, name: &str, usual: Option<&Span>) -> Rounds {
    let passed = self.passed(function, number, name, usual).into_iter();
    passed.map(|at| at.map_or_else(|| Case::always(NOWHERE), |at| self.values(&at))).collect()
  }

  /// Where each of those calls says it, when the code does.
  fn passed(&self, function: usize, number: usize, name: &str, usual: Option<&Span>) -> Vec<Option<Span>> {
    let place = self.functions[function].place;
    let called = &self.places[place].name;
    let mut passed = Vec::new();
    for at in self.uses_of(place) {
      let rest = &self.code[at + called.len()..];
      let open = at + called.len() + rest.len() - rest.trim_start_matches(' ').len();
      // Passed along, it can be called with anything.
      if !self.code[open..].starts_with('(') {
        return vec![None];
      }
      if self.set_by(called, at) != Some(place) {
        // Another function of that name can be the one this calls.
        passed.push(None);
        continue;
      }
      let arguments = self.arguments(open + 1);
      let positional = arguments.iter().take(number + 1).all(|(name, _)| name.is_empty());
      let argument = match arguments.iter().find(|(given, _)| *given == name) {
        Some((_, argument)) => Some(argument),
        None if positional && number < arguments.len() => Some(&arguments[number].1),
        None if arguments.iter().any(|(name, _)| *name == "*") => None,
        None => usual,
      };
      passed.push(argument.cloned());
    }
    // `f"{save(orders)}"` calls it too.
    passed.extend(self.quoted.get(called).map(|_| None));
    passed
  }
}

/* ---------------------------------- its texts --------------------------------- */

impl Python {
  /// The texts the expression at `at` can be.
  fn said(&self, at: &Span) -> Vec<Case<String>> {
    let at = self.bare(at);
    if at.is_empty() {
      return Case::always(MADE.into());
    }
    let said = || match self.joined(at.start) {
      (texts, None) => texts,
      // There's more to it: `"orders" if full else "returns"`.
      (_, Some(end)) if end > at.end || !self.code[end..at.end].trim().is_empty() => Vec::new(),
      (texts, _) => texts,
    };
    self.said.get(at.clone(), Case::always(MADE.into()), || {
      let said = self.follow(said).filter(|said| !said.is_empty());
      said.unwrap_or_else(|| Case::always(MADE.into()))
    })
  }

  /// The texts of what a variable can hold.
  fn said_by(&self, held: Vec<Case<Span>>) -> Vec<Case<String>> {
    let said = held.iter().flat_map(|value| then(&value.when, self.said(&value.is)));
    let said: Vec<Case<String>> = said.take(MOST + 1).collect();
    if said.is_empty() || said.len() > MOST {
      return Case::always(MADE.into());
    }
    said
  }

  /// Where the code goes on after what leaves a text as good as it is: `.strip()`.
  fn past(&self, mut rest: Span) -> usize {
    static CALL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*\.\s*(?:strip|lower|upper|format)\s*\(").unwrap());
    while let Some(call) = CALL.find(&self.code[rest.clone()]) {
      rest.start = self.after(rest.start + call.end()).min(rest.end);
    }
    rest.start
  }

  /// The texts as `calls` have them: `.lower()`.
  fn cased(&self, said: Vec<Case<String>>, calls: &str) -> Vec<Case<String>> {
    let case: fn(&str) -> String = match (calls.rfind(".lower"), calls.rfind(".upper")) {
      (None, None) => return said,
      (lower, upper) if lower > upper => str::to_lowercase,
      _ => str::to_uppercase,
    };
    said.into_iter().map(|text| Case { is: case(&text.is), when: text.when }).collect()
  }

  /// The texts that the strings and variables at `at` make, with those added to
  /// them, and where they end, unless something in them is made at run time.
  fn joined(&self, mut at: usize) -> (Vec<Case<String>>, Option<usize>) {
    static PIECE: Lazy<Regex> =
      Lazy::new(|| Regex::new(r#"^\s*(?:"(\d+)"|([A-Za-z_]\w*)((?:\s*\[\s*"\d+"\s*\])*))"#).unwrap());
    // `"%s_daily" % table`.
    static PERCENT: Lazy<Regex> = Lazy::new(|| Regex::new(r"%(?:\(\w+\))?[sdr]").unwrap());
    let mut texts = Case::always(String::new());
    let end = self.statement(at).end;
    let mut made = false;
    loop {
      let piece = PIECE.captures(&self.code[at..end]);
      let said_to = at + piece.as_ref().map_or(0, |caps| caps[0].len());
      let next = self.past(said_to..end);
      let rest = self.code[next..end].trim_start();
      let number = piece.as_ref().and_then(|caps| caps.get(1)?.as_str().parse::<usize>().ok());
      let string = number.and_then(|number| self.strings.get(number));
      let name = piece.as_ref().and_then(|caps| caps.get(2)).filter(|_| !rest.starts_with(['.', '(', '[']));
      let said = match (string, name) {
        (Some(string), _) if rest.starts_with('%') => {
          Case::always(PERCENT.replace_all(&string.text, MADE).into_owned())
        }
        (Some(string), _) => self.filled(string, at),
        (_, Some(name)) => {
          let keys = piece.as_ref().and_then(|caps| caps.get(3)).map_or("", |keys| keys.as_str());
          self.said_by(self.variable(name.as_str(), &self.keys(keys), at + name.start()))
        }
        _ => Case::always(MADE.into()),
      };
      texts = added(&texts, &self.cased(said, &self.code[said_to..next]));
      let plus = if string.is_none() && name.is_none() || rest.starts_with('%') {
        made = true;
        self.plus(next..end)
      } else {
        rest.starts_with('+').then(|| end - rest.len())
      };
      let Some(plus) = plus else { return (texts, (!made).then_some(next)) };
      at = plus + 1;
    }
  }

  /// Where something is added to the expression at `at`.
  fn plus(&self, at: Span) -> Option<usize> {
    let code = self.code.as_bytes();
    let mut i = at.start;
    while i < at.end {
      match code[i] {
        b'+' => return Some(i),
        b',' | b')' | b']' | b'}' => return None,
        b'(' | b'[' | b'{' => i = self.brackets.close(i)?,
        _ => {}
      }
      i += 1;
    }
    None
  }

  /// The texts of a string, with what its f-string's names hold at `at`.
  fn filled(&self, string: &Literal, at: usize) -> Vec<Case<String>> {
    if !string.format {
      return Case::always(string.text.clone());
    }
    let mut texts = Case::always(String::new());
    let mut from = 0;
    for caps in HOLE.captures_iter(&string.text) {
      let hole = caps.get(0).unwrap();
      // `{{name}}` is that name in braces.
      if string.text[..hole.start()].ends_with('{') && string.text[hole.end()..].starts_with('}') {
        continue;
      }
      texts = added(&texts, &Case::always(string.text[from..hole.start()].to_string()));
      texts = added(&texts, &self.hole(&caps, at));
      from = hole.end();
    }
    added(&texts, &Case::always(string.text[from..].to_string()))
  }

  /// The texts of what an f-string at `at` has in braces.
  fn hole(&self, caps: &Captures, at: usize) -> Vec<Case<String>> {
    static KEY: Lazy<Regex> = Lazy::new(|| Regex::new(r#"'([^'\]]*)'|"([^"\]]*)""#).unwrap());
    let keys = KEY.captures_iter(&caps[2]);
    let keys: Vec<&str> = keys.filter_map(|key| key.get(1).or(key.get(2))).map(|key| key.as_str()).collect();
    self.cased(self.said_by(self.variable(&caps[1], &keys, at)), &caps[3])
  }
}

/* --------------------------------- where it goes -------------------------------- */

impl Python {
  /// Where the string or the variable at `at` goes next.
  fn flow(&self, at: usize) -> Flow {
    let Some(statement) = self.statements.get(self.number(at)) else { return Flow::Kept(Vec::new()) };
    let mut inner = at;
    loop {
      let brackets = self.brackets.around(inner, statement.at.start);
      // `[spark.sql(query) for query in queries]`.
      let from = brackets.as_ref().map_or(statement.at.start, |brackets| brackets.start);
      let looped = statement.loops.iter().filter(|(list, _)| list.start > from && list.contains(&inner));
      let looped: Vec<usize> = looped.map(|(_, place)| *place).collect();
      if !looped.is_empty() {
        return Flow::Kept(looped);
      }
      let Some(brackets) = brackets else { break };
      inner = brackets.start;
      let Some(function) = self.function(inner) else { continue };
      let argument =
        || self.arguments(inner + 1).into_iter().enumerate().find(|(_, (_, argument))| argument.contains(&at));
      let own = self.own(&function);
      if own.is_empty() {
        return Flow::Call(function, argument().is_none_or(|(n, _)| n == 0));
      }
      let parameter = argument().filter(|_| own.len() == 1).and_then(|(n, (name, _))| {
        let mut parameters = self.functions[own[0]].parameters.iter().copied().peekable();
        // The first of a method's is its object.
        let object = parameters.peek().is_some_and(|first| matches!(self.places[*first].name.as_str(), "self" | "cls"));
        let n = n + usize::from(object);
        parameters.find(|parameter| match self.places[*parameter].how {
          Set::Passed(_, number, _) if name.is_empty() => number == n,
          _ => self.places[*parameter].name == name,
        })
      });
      return Flow::Own(function, parameter);
    }
    Flow::Kept(statement.sets.clone())
  }

  /// The notebook's own functions that a call of `function` can be of.
  fn own(&self, function: &Span) -> Vec<usize> {
    let name = &self.code[function.clone()];
    let of = self.code[..function.start].strip_suffix('.');
    let its_own = of.is_none_or(|of| of.ends_with("self"));
    let places = match of {
      None => self.can_be_set_by(name, function.start),
      // `spark.sql` is Spark's, and `cursor.execute` a database's.
      Some(of) if !its_own && (name == "sql" || of.ends_with("cursor") || of.ends_with("cur")) => Vec::new(),
      Some(_) => {
        let classes =
          self.classes.iter().map(|class| &self.scopes[*class]).filter(|class| class.sets.contains_key(name));
        // `self` is of the class it's in, unless that has the method from another.
        let here = classes.clone().filter(|class| its_own && class.at.contains(&function.start)).last();
        let classes: Vec<&Scope> = here.map_or_else(|| classes.collect(), |class| vec![class]);
        classes.iter().flat_map(|class| &class.sets[name]).copied().collect()
      }
    };
    let own = places.into_iter().filter_map(|place| match self.places[place].how {
      Set::Function(own) => Some(own),
      _ => None,
    });
    // `self.engine.execute(sql)` in a method `execute` is what that wraps.
    own.filter(|own| its_own || !self.scopes[self.functions[*own].scope].at.contains(&function.start)).collect()
  }

  /// The name of the function that the bracket at `open` calls: `sql` in
  /// `spark.sql(`. None in `if (`, or when it only gives back what it's passed.
  fn function(&self, open: usize) -> Option<Span> {
    const NOT_CALLS: [&str; 29] = [
      "and", "or", "not", "in", "is", "if", "elif", "else", "for", "while", "return", "yield", "lambda", "await",
      "with", "assert", "dedent", "cleandoc", "str", "join", "strip", "format", "enumerate", "sorted", "reversed",
      "list", "tuple", "set", "zip",
    ];
    let before = self.code[..open].trim_end_matches(' ');
    let start = before.trim_end_matches(is_word).len();
    let name = &before[start..];
    let calls = self.code[open..].starts_with('(') && !name.is_empty() && !NOT_CALLS.contains(&name);
    calls.then_some(start..before.len())
  }

  /// Where the string or the variable at `at` ends up.
  fn goes(&self, at: usize) -> Goes {
    const SHOWN: [&str; 16] = [
      "print", "display", "displayhtml", "log", "debug", "info", "warn", "warning", "error", "exception", "critical",
      "exit", "fail", "len", "type", "isinstance",
    ];
    const ELSEWHERE: [&str; 12] = [
      "option", "options", "execute", "executemany", "executescript", "executequery", "executeupdate", "query",
      "read_sql", "read_sql_query", "read_database", "text",
    ];
    let (function, own, first) = match self.flow(at) {
      Flow::Kept(places) => {
        let goes: Vec<Goes> = places.into_iter().map(|place| self.place_goes(place)).collect();
        return most(&goes);
      }
      Flow::Own(function, parameter) => {
        // What a parameter is unless it's passed, of a function that nothing calls.
        let defines = self.statements.get(self.number(at)).and_then(|statement| statement.defines);
        if self.is_defined(function.start) && defines.is_some_and(|scope| !self.called.contains(&scope)) {
          return Goes::Shown;
        }
        let goes = parameter.map_or(Goes::Unknown, |parameter| self.place_goes(parameter));
        if goes != Goes::Unknown {
          return goes;
        }
        (function, true, true)
      }
      Flow::Call(function, first) => (function, false, first),
    };
    let name = &self.code[function];
    let error = ["Error", "Exception", "Warning"].iter().any(|kind| name.ends_with(kind));
    match name.to_lowercase().as_str() {
      name if error || SHOWN.contains(&name) => Goes::Shown,
      _ if own => Goes::Unknown,
      "sql" if first => Goes::Spark,
      "sql" => Goes::Shown,
      name if ELSEWHERE.contains(&name) => Goes::Elsewhere,
      _ => Goes::Unknown,
    }
  }

  /// Where what `place` sets goes, by all that the code does with it.
  fn place_goes(&self, place: usize) -> Goes {
    let goes = || {
      let mut goes: Vec<Goes> = self.uses_of(place).into_iter().map(|at| self.goes(at)).collect();
      // A message can quote what another database runs.
      let elsewhere = most(&goes) == Goes::Elsewhere;
      let quoted = self.of(&self.quoted, place).into_iter().map(|at| self.goes(at));
      goes.extend(quoted.filter(|goes| !elsewhere || *goes != Goes::Unknown));
      goes
    };
    self.place_goes.get(place, Goes::Unknown, || most(&self.follow(goes).unwrap_or_default()))
  }
}

/* ----------------------------------- parts ---------------------------------- */

impl Python {
  /// What's inside the brackets that are all of the expression at `at`.
  fn inside(&self, at: &Span) -> Option<(char, Span)> {
    let at = self.trimmed(at);
    let bracket = self.code[at.clone()].chars().next().filter(|c| matches!(c, '(' | '[' | '{'))?;
    (self.brackets.close(at.start)? + 1 == at.end).then(|| (bracket, at.start + 1..at.end - 1))
  }

  /// The expression at `at` without brackets around it that say nothing: `("orders")`.
  fn bare(&self, at: &Span) -> Span {
    let mut at = self.trimmed(at);
    while let Some(('(', inner)) = self.inside(&at) {
      if self.code[inner.clone()].trim_end().ends_with(',') || self.parts(inner.clone(), b',').len() != 1 {
        break;
      }
      at = self.trimmed(&inner);
    }
    at
  }

  /// Where the first `by` is outside brackets in what's at `at`, or where that ends.
  fn until(&self, at: Span, by: u8) -> usize {
    let code = self.code.as_bytes();
    let mut i = at.start;
    while i < at.end {
      match code[i] {
        c if c == by => return i,
        b'(' | b'[' | b'{' => i = self.brackets.close(i).unwrap_or(at.end),
        _ => {}
      }
      i += 1;
    }
    at.end
  }

  /// The parts of what's at `at` that `by` separates outside brackets.
  fn parts(&self, at: Span, by: u8) -> Vec<Span> {
    let mut parts = Vec::new();
    let mut start = at.start;
    while start < at.end {
      let end = self.until(start..at.end, by);
      parts.push(start..end);
      start = end + 1;
    }
    parts.retain(|part| !self.code[part.clone()].trim().is_empty());
    parts
  }

  fn trimmed(&self, at: &Span) -> Span {
    let text = &self.code[at.clone()];
    let start = at.start + text.len() - text.trim_start().len();
    start..start + text.trim().len()
  }
}

/// When two things are both so, if they can be: not in two rounds of one loop.
fn both(one: &When, other: &When) -> Option<When> {
  let round = |of: usize| one.iter().find(|(known, _)| *known == of).map(|(_, round)| *round);
  if other.iter().any(|(of, n)| round(*of).is_some_and(|known| known != *n)) {
    return None;
  }
  let more = other.iter().filter(|(of, _)| round(*of).is_none());
  Some(one.iter().chain(more).copied().collect())
}

/// The ones of `cases` that can be so when `when` is.
fn then<T>(when: &When, cases: Vec<Case<T>>) -> Vec<Case<T>> {
  cases.into_iter().filter_map(|case| Some(Case { when: both(when, &case.when)?, is: case.is })).collect()
}

/// What each round of the loop, or call of the function, at `of` gives.
fn numbered(of: usize, rounds: Rounds) -> Vec<Case<Span>> {
  let cases = rounds.into_iter().enumerate().flat_map(|(n, cases)| then(&vec![(of, n)], cases));
  cases.take(MOST + 1).collect()
}

/// What some code can be, unless that's nothing it says, or more than it's worth following.
fn few(cases: Vec<Case<Span>>) -> Vec<Case<Span>> {
  if cases.is_empty() || cases.len() > MOST {
    return Case::always(NOWHERE);
  }
  cases
}

/// Each of `texts` with what `more` adds to it at the same time.
fn added(texts: &[Case<String>], more: &[Case<String>]) -> Vec<Case<String>> {
  let mut all = Vec::new();
  let mut length = 0;
  for (text, more) in texts.iter().flat_map(|text| more.iter().map(move |more| (text, more))) {
    let Some(when) = both(&text.when, &more.when) else { continue };
    length += text.is.len() + more.is.len();
    if all.len() == MOST || length > LONGEST {
      // More than it's worth following.
      let made = texts.iter().map(|text| Case { is: format!("{}{MADE}", text.is), when: text.when.clone() });
      return made.collect();
    }
    all.push(Case { is: format!("{}{}", text.is, more.is), when });
  }
  all
}

/// Each text once, whenever it's said.
fn distinct(said: Vec<Case<String>>) -> Vec<String> {
  let mut known = HashSet::new();
  said.into_iter().map(|case| case.is).filter(|text| known.insert(text.clone())).collect()
}

/// What to go by when something goes to more than one place.
fn most(goes: &[Goes]) -> Goes {
  let order = [Goes::Spark, Goes::Unknown, Goes::Elsewhere, Goes::Shown];
  order.into_iter().find(|one| goes.contains(one)).unwrap_or(Goes::Unknown)
}

fn is_word(c: char) -> bool {
  c.is_alphanumeric() || c == '_'
}

/// The string that starts at `start`, and where the code goes on after it. No
/// string when its line ends first, as in a shell command.
fn read_string(chars: &[char], start: usize, raw: bool) -> (Option<String>, usize) {
  let quote = chars[start];
  let triple = chars[start..].starts_with(&[quote; 3]);
  let mut i = start + if triple { 3 } else { 1 };
  let mut text = String::new();
  while i < chars.len() {
    match chars[i] {
      '\\' if i + 1 < chars.len() => {
        match chars[i + 1] {
          _ if raw => text.extend(&chars[i..i + 2]),
          'n' | 'r' => text.push('\n'),
          't' => text.push('\t'),
          '\n' => {}
          escaped @ ('\'' | '"' | '\\') => text.push(escaped),
          _ => text.extend(&chars[i..i + 2]),
        }
        i += 2;
      }
      c if c == quote && (!triple || chars[i..].starts_with(&[quote; 3])) => {
        return (Some(text), i + if triple { 3 } else { 1 });
      }
      '\n' if !triple => return (None, i),
      c => {
        text.push(c);
        i += 1;
      }
    }
  }
  (None, i)
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Some code, read. `# cell` starts a cell, and `# parameters` the parameters'.
  fn read(code: &str) -> Python {
    let mut python = Python::new();
    for cell in code.split("# cell\n") {
      python.add(cell, cell.starts_with("# parameters"));
    }
    python.finish();
    python
  }

  /// The texts that the first `use(…)` in `code` can be passed.
  fn used(code: &str) -> Vec<String> {
    let python = read(code);
    let at = python.code().find("use(").unwrap() + "use(".len();
    python.texts(&python.arguments(at)[0].1)
  }

  #[test]
  fn python_is_read_as_python() {
    let python = read(
      r##"%pip install "x>=1"  # not 'this'
!echo it's here
a = f'it\'s {b}' "and" + 'more'
c = r"C:\new"; d = """two "quoted"
lines"""  # 'c'
spark.sql(["x"], ("y"), f"{z}" f"w")
"on its " \
  "own"
"another""##,
    );
    let strings: Vec<&str> = python.strings.iter().map(|string| string.text.as_str()).collect();
    assert_eq!(
      strings,
      ["x>=1", "it's {b}", "andmore", "C:\\new", "two \"quoted\"\nlines", "x", "y", "{z}w", "on its own", "another"]
    );
    assert_eq!(
      python.code,
      "%pip install \"0\"  \n!echo it\na = \"1\" +\"2\"\nc = \"3\"; d = \"4\"  \n\
       spark.sql([\"5\"], (\"6\"), \"7\")\n\"8\"\n\"9\"\n"
    );
  }

  #[test]
  fn a_name_holds_what_the_code_set_it_to() {
    for (code, texts) in [
      ("a = 'orders'\nuse(a)", vec!["orders"]),
      ("use('Orders'.strip( ).lower())", vec!["orders"]),
      ("a = 'Orders'\nuse(a.lower() + f'_{a.strip().upper()}' + a.strip())", vec!["orders_ORDERSOrders"]),
      ("def f():\n  use(name=a)\n# cell\na: str = ('orders')", vec!["orders"]),
      ("a = 'gold'\nb = f'{a}.{ a }'\nc = b + '_' + a\nuse(c)", vec!["gold.gold_gold"]),
      ("a = 'gold'\nuse(f'{a}_{{a}}' + '{a}')", vec!["gold_{{a}}{a}"]),
      ("a, (b, c) = 'orders', ('customers', 'regions')\nuse(b + c)", vec!["customersregions"]),
      ("a = b = 'orders'\nuse(a + b)", vec!["ordersorders"]),
      // A loop's list, by itself or kept, and a dictionary.
      ("for a in ['x', 'y']:\n  use(a)", vec!["x", "y"]),
      ("for a, df in [('x', one), ('y', two)]: use(f'{a}_new')", vec!["x_new", "y_new"]),
      ("all = ('x', 'y',)\nfor n, a in enumerate(all, start=1):\n  use(a)", vec!["x", "y"]),
      ("all = {'x': one, 'y': two}\nfor (a, df) in all.items():\n  use(a)", vec!["x", "y"]),
      ("all = {'x': (1, 'one'), 'y': (2, 'two')}\nfor a, (n, b) in all.items():\n  use(a + b)", vec!["xone", "ytwo"]),
      ("for a in {'x': 'one', 'y': 'two'}:\n  use(a)", vec!["x", "y"]),
      ("for a in sorted({'x': 'one', 'y': 'two'}.values()):\n  use(a)", vec!["one", "two"]),
      ("all = ['x', 'y']\nread = {a: use(a) for a in all if a}", vec!["x", "y"]),
      ("a = 'x'\n[use(a) for a in [a, 'y']]", vec!["x", "y"]),
      ("a = ['x', 'y']\n[use(b + a) for a in a for b in [a]]", vec!["xx", "yy"]),
      ("for a, _, *rest in [('x', 1, 2, 3)]:\n  use(a)", vec!["x"]),
      ("one = ['x']\nfor a in one + (['y'] + list(('z',))):\n  use(a)", vec!["x", "y", "z"]),
      ("one = ['x']\nfor a in [*one, 'y']:\n  use(a)", vec!["x", "y"]),
      ("all = [{'a': 'x', 'b': 1}, {'a': 'y'}]\nfor one in all:\n  use(one['a'])", vec!["x", "y"]),
      (
        "all = {'x': {'a': {'b': 'y'}}}\nfor name, one in all.items():\n  use(f'{name}_{one[\"a\"][\"b\"]}')",
        vec!["x_y"],
      ),
      // What a function is called with, wherever that is.
      ("def f(df, a, mode='append'):\n  use(a)\nf(one, 'x')\n# cell\nf(two, a='y')", vec!["x", "y"]),
      ("def f(df, a: str = 'z') -> None:\n  use(a)\nf(one)\nfor name in ['x']:\n  f(two, name)", vec!["z", "x"]),
      ("a = 'x'\ndef f(a=a): use(a)\nf()", vec!["x"]),
      // Not from code that never runs.
      ("def f(a):\n  use(a)\nf('x')\ndef g():\n  f('y')", vec!["x"]),
      // The same name elsewhere is another one.
      ("def f(a):\n  b = a\n  use(b)\ndef g(a, b):\n  pass\nf('x')\ng('y', 'z')\nb = 'w'", vec!["x"]),
      ("a = 'x'\nold = [a for a in names]\nbig = map(lambda a: a + 1, names)\nuse(a)", vec!["x"]),
      ("def f(a):\n  use(a)\nclass One:\n  a = 'y'\n  def f(self, a):\n    pass\nf('x')\nOne().f('z')", vec!["x"]),
    ] {
      assert_eq!(used(code), texts, "{code}");
    }
  }

  #[test]
  fn a_name_set_again_holds_what_it_was_set_to_last() {
    for (code, texts) in [
      ("a = 'x'\nuse(a)\n# cell\na = 'y'\nsave(a)", vec!["x"]),
      ("a = 'x'\nsave(a)\n# cell\na = 'y'\nuse(a)", vec!["y"]),
      ("a = 'x'\n# cell\na = 'y'\nif full:\n  for n in rows:\n    use(a)", vec!["y"]),
      (
        "for a in ['x']:\n  save(a)\nfor a in ['y', 'z']:\n  b = a + '_new'\n  use(b)\nfor a in all:\n  b = a",
        vec!["y_new", "z_new"],
      ),
      ("def f(a):\n  a = a.strip()\n  a = f'{a}_new'\n  use(a)\nf('x')", vec!["x_new"]),
      ("def f(a):\n  a = 'old_' + a\n  use(a)\nf('x')", vec!["old_x"]),
      ("def f(a):\n  save(a)\nf('x')\n# cell\ndef f(a):\n  use(a)\nf('y')", vec!["y"]),
      // It can be either, or a loop's last.
      ("a = 'x'\nif full:\n  a = 'y'\nuse(a)", vec!["{"]),
      ("a = 'x'\nif full: a = 'y'\nuse(a)", vec!["{"]),
      ("a = 'x'\nfor n in rows:\n  use(a)\n  a = 'y'", vec!["{"]),
      ("a = 'x'\nwhile more:\n  if n:\n    use(a)\n  else:\n    a = 'y'", vec!["{"]),
      ("for a in ['x', 'y']:\n  save(a)\nuse(a)", vec!["{"]),
      ("for a in ['x', 'y']:\n  b = a\nuse(b)", vec!["{"]),
      ("a = 'x'\ndef f():\n  use(a)\nf()\na = 'y'\nf()", vec!["{"]),
      ("a = 'x'\ndef f(): use(a)\na = 'y'\nf()", vec!["{"]),
      ("a = 'x'\nfrom settings import a\nuse(a)", vec!["{"]),
      ("a = 'x'\na = a_of(b := 'y')\nuse(a)", vec!["{"]),
      ("if full:\n  def f(a):\n    use(a)\nelse:\n  def f(a):\n    save(a)\nf('x')", vec!["{"]),
    ] {
      assert_eq!(used(code), texts, "{code}");
    }
  }

  #[test]
  fn names_that_are_set_together_go_together() {
    for (code, texts) in [
      ("for a, b in [('x', '1'), ('y', '2')]:\n  use(f'{a}{b}')", vec!["x1", "y2"]),
      ("for a, b in {'x': '1', 'y': '2'}.items():\n  c = a + b\n  use(c + a)", vec!["x1x", "y2y"]),
      ("def f(df, a, b):\n  use(a + b)\nf(one, 'x', '1')\nf(two, b='2', a='y')", vec!["x1", "y2"]),
      (
        "def f(a, b):\n  use(a + b)\nfor a, b in [('x', '1'), ('y', '2')]:\n  f(a, b)\nf('z', '3')",
        vec!["x1", "y2", "z3"],
      ),
      ("def f(a, all):\n  for b in all:\n    use(a + b)\nf('x', ['1', '2'])\nf('y', ['3'])", vec!["x1", "x2", "y3"]),
      ("for a, all in {'x': ['1', '2'], 'y': ['3']}.items():\n  for b in all:\n    use(a + b)", vec!["x1", "x2", "y3"]),
      ("for one in [{'a': 'x', 'b': '1'}, {'a': 'y', 'b': '2'}]:\n  use(one['a'] + one['b'])", vec!["x1", "y2"]),
      // These go with each.
      ("for a in ['x', 'y']:\n  for b in ['1', '2']:\n    use(a + b)", vec!["x1", "x2", "y1", "y2"]),
    ] {
      assert_eq!(used(code), texts, "{code}");
    }
  }

  #[test]
  fn a_name_that_can_be_anything_is_made_at_run_time() {
    for code in [
      "use(a)",
      "a = pick()\nuse(a)",
      "a = 'x' if full else 'y'\nuse(a)",
      "a = 'x.y'.split('.')[0]\nuse(a)",
      "a, b = 'xy'\nuse(a)",
      "use(a.name)\na = 'x'",
      "a = 'x'\nuse(a.replace('x', 'y'))",
      "a = 'x'\nuse(a.lower().name)",
      // Something else can set it, or what runs the notebook.
      "a = 'x'\na += 'y'\nuse(a)",
      "# parameters\na = 'x'\n# cell\nuse(a)",
      "a = 'x'\ndef f():\n  global a\n  a = 'y'\nuse(a)",
      "with open(path) as a:\n  use(a)",
      "a = a\nuse(a)",
      // A list the code adds to, or that isn't written out.
      "all = ['x']\nall.append(name)\nfor a in all:\n  use(a)",
      "all = ['x']\nmore = all\nmore.append(name)\nfor a in all:\n  use(a)",
      "all = ['x']\ndef f(to):\n  to.append(name)\nf(all)\nfor a in all:\n  use(a)",
      "all = {'x': ['y']}\nall['x'].append(name)\nfor a in all['x']:\n  use(a)",
      "all = [{'a': 'x'}]\nfor one in all:\n  one['a'] = name\nfor one in all:\n  use(one['a'])",
      "all = ['x']\nmore = {'a': all}\nmore['a'].append(name)\nfor a in all:\n  use(a)",
      "all = ['x']\nfor one in [all]:\n  one.append(name)\nfor a in all:\n  use(a)",
      "all = {'x': one}\nall['y'] = two\nfor a in all:\n  use(a)",
      "all = {'x': 'y'}\nuse(all['z'])",
      "all = {'x': 'y'}\nuse(all['x'].name)",
      "all = ['x']\nuse(all[0])",
      "for a in spark.catalog.listTables():\n  use(a)",
      "for a in all:\n  use(a)",
      "all = ['x', 'y']\nfor a in set(all) - {'x'}:\n  use(a)",
      "all = ['x', 'y']\nfor a in all[1:]:\n  use(a)",
      "all = ['x', 'y']\nfor a in all if full else []:\n  use(a)",
      // A function that isn't called, or is passed along.
      "def f(a):\n  use(a)",
      "def f(a):\n  use(a)\npool.map(f, names)\nf('x')",
      "def f(a):\n  use(a)\nf(*names)",
      "class Writer:\n  def f(self, a):\n    use(a)\nWriter().f('x')",
    ] {
      assert_eq!(used(code), ["{"], "{code}");
    }
    // Only a part of it, or one of them.
    assert_eq!(used("use('gold_' + a)"), ["gold_{"]);
    assert_eq!(used("use('gold_' + pick(a, 'b') + '_' + 'day', a)"), ["gold_{_day"]);
    assert_eq!(used("use('orders'.lower().strip() + a)"), ["orders{"]);
    assert_eq!(used("use('%s_daily' % a)"), ["{_daily"]);
    assert_eq!(used("for a in ['x', name]:\n  use(f'{a}_new')"), ["x_new", "{_new"]);
    assert_eq!(used("one = ['x']\nfor a in one + more():\n  use(a)"), ["x", "{"]);
    // Another list has what's in this one.
    assert_eq!(used("one = ['x']\nall = [*one, 'y']\nall.append(name)\nfor a in one:\n  use(a)"), ["x"]);
    assert_eq!(used("def f(a):\n  use(a)\nf('x')\nprint(f'{f(name)}')"), ["x", "{"]);
  }

  #[test]
  fn code_runs_when_something_calls_it() {
    let runs = |code: &str| {
      let python = read(code);
      python.runs(python.code().find("use(").unwrap())
    };
    for code in [
      "use(1)",
      "if __name__ == '__main__':\n  use(1)",
      "def f():\n  use(1)\nf()",
      "def f():\n  use(1)\ndef g():\n  f()\n# cell\ng()",
      "def f():\n  use(1)\npool.map(f, names)",
      "class One:\n  def f(self):\n    self.g()\n  def g(self):\n    use(1)\nOne().f()",
      "class One:\n  def __init__(self):\n    use(1)\nOne()",
      "class One:\n  use(1)",
      "@udf\ndef f():\n  use(1)",
      "def f():\n  use(1)\nglobals()['f']()",
      "def f():\n  use(1)\nprint(f'{f()}')",
      "def f_all():\n  use(1)\nglobals()[f'f_{name}']()",
      "class Load(Thread):\n  def run(self):\n    use(1)\nLoad().start()",
      "def f():\n  use(1)\nf()\ndef f():\n  pass\nf()",
      "def f():\n  use(1)\nf = timed(f)\nf()",
      "def f(): use(1)\nf()",
      "def f():\n  use(1)\ndef g(a=f()):\n  pass",
      "def f(a=use(1)):\n  pass",
    ] {
      assert!(runs(code), "{code}");
    }
    for code in [
      "def f():\n  use(1)",
      "def f():\n  use(1)\n  f()",
      "def f(): use(1)",
      "def f():\n  use(1)\ndef g(): f()",
      "def f():\n  if full:\n    use(1)\ndef g():\n  f()",
      "class One:\n  def f(self):\n    use(1)",
      "class One(object):\n  def f(self):\n    use(1)",
      "def f():\n  use(1)\ndef f():\n  pass\nf()",
    ] {
      assert!(!runs(code), "{code}");
    }
  }

  #[test]
  fn a_text_goes_where_the_code_that_gets_it_says() {
    let goes = |code: &str| {
      let python = read(code);
      python.strings(&(0..python.code().len())).into_iter().find(|(at, _)| python.text(*at) == ["it"]).unwrap().1
    };
    for (code, to) in [
      ("spark.sql('it')", Goes::Spark),
      ("spark.sql(query, args={'a': 'it'})", Goes::Shown),
      ("a = 'it'\nprint(a)\nspark.sql(a)", Goes::Spark),
      ("a = 'it'\nspark.sql(a)\na = 'other'\ncursor.execute(a)", Goes::Spark),
      ("a = 'other'\nspark.sql(a)\na = 'it'\ncursor.execute(a)", Goes::Elsewhere),
      ("a = 'it'\na += ' more'\ncursor.execute(a)", Goes::Elsewhere),
      ("for a in ['it']:\n  conn.execute(text(a))", Goes::Elsewhere),
      ("all = [('it', 1)]\nfor a, n in enumerate(all):\n  run(a)", Goes::Unknown),
      ("all = ['it']\nfound = [spark.sql(a) for a in all]\nprint(found)", Goes::Spark),
      ("found = {n: spark.sql(a) for n, a in {'x': 'it'}.items()}\nprint(found)", Goes::Spark),
      ("all = ['it']\nprint(a for a in all if a)", Goes::Shown),
      ("all = ['it']\nprint([run(a) for a in all])", Goes::Unknown),
      ("a = 'it'\nprint(a)\n[spark.sql(a) for a in [a, b]]", Goes::Spark),
      ("def f(conn, a):\n  conn.execute(a)\nf(erp, 'it')", Goes::Elsewhere),
      ("def f(conn, a):\n  conn.execute(a)\nb = 'it'\nf(erp, a=b)", Goes::Elsewhere),
      ("def f(a):\n  spark.sql(a)\ndef g(b):\n  f(b)\ng('it')", Goes::Spark),
      ("def sql(a):\n  cursor.execute(a)\nsql('it')", Goes::Elsewhere),
      ("a = 'it'\ncursor.execute(a)\ndef f():\n  spark.sql(a)", Goes::Elsewhere),
      ("a = 'it'\ndef f(b=a):\n  spark.sql(b)\nf()", Goes::Spark),
      ("def f(a='it'):\n  spark.sql(a)\nf()", Goes::Spark),
      ("def f(a='it'):\n  spark.sql(a)", Goes::Shown),
      ("def f(a=spark.sql('it')):\n  pass", Goes::Spark),
      ("def f(a):\n  print(a)\nf('it')", Goes::Shown),
      ("def f(a):\n  print(a)\n# cell\ndef f(a):\n  spark.sql(a)\nf('it')", Goes::Spark),
      ("print('it')", Goes::Shown),
      ("a = 'it'\nprint(a)", Goes::Shown),
      ("a = 'it'\nprint(f'{a}')", Goes::Shown),
      ("a = 'it'\nprint(a)\nspark.sql(f'{a} LIMIT 5')", Goes::Spark),
      ("if full:\n  a = 'it'\nelse:\n  a = 'other'\nprint(a)\nspark.sql(f'{a}')", Goes::Spark),
      ("raise ValueError('it')", Goes::Shown),
      ("'it'", Goes::Shown),
      // It says nothing of these.
      ("a = 'it'", Goes::Unknown),
      ("a = 'it'\nprint(a)\nsteps.append(a)", Goes::Unknown),
      ("def f():\n  return 'it'", Goes::Unknown),
      ("run('it')", Goes::Unknown),
      ("stop_on_error('it')", Goes::Unknown),
      // A method of a class of its own, which can be called like what it wraps.
      ("class Db:\n  def execute(self, a):\n    spark.sql(a)\nDb().execute('it')", Goes::Spark),
      ("class Db:\n  def execute(self, b, a):\n    self.db.execute(a)\nDb().execute(1, 'it')", Goes::Elsewhere),
      ("class Db:\n  def execute(self, a):\n    spark.sql(a)\ncursor.execute('it')", Goes::Elsewhere),
      (
        "class Db:\n  def run(self, b, a):\n    spark.sql(a)\n  def all(self):\n    self.run(1, a='it')\ndb.all()",
        Goes::Spark,
      ),
      ("class Db:\n  @staticmethod\n  def run(a, b):\n    spark.sql(a)\nDb.run('it', 1)", Goes::Spark),
      ("class Db:\n  def sql(self, a):\n    cursor.execute(a)\nspark.sql('it')", Goes::Spark),
      (
        "class A:\n  def go(self, a):\n    print(a)\nclass B:\n  def go(self, a):\n    print(a)\nb.go('it')",
        Goes::Unknown,
      ),
      // What only quotes it.
      ("a = 'it'\ncursor.execute(a)\nsend(f'Ran {a}')", Goes::Elsewhere),
      ("a = 'it'\ncursor.execute(a)\nspark.sql(f'{a}')", Goes::Spark),
      ("a = 'it'\nprint(a)\nrun(f'{a};')", Goes::Unknown),
      ("def execute(a):\n  spark.sql(a)\ncursor.execute('it')", Goes::Elsewhere),
      ("def f(a):\n  f(a)\nf('it')", Goes::Unknown),
      // `self` is of the class it's in, unless that has the method from another.
      (
        "class A:\n  def f(self, a):\n    print(a)\nclass B:\n  def f(self, a):\n    spark.sql(a)\n  def g(self):\n    self.f('it')\nb.g()",
        Goes::Spark,
      ),
      ("class A:\n  def f(self, a):\n    spark.sql(a)\nclass B(A):\n  def g(self):\n    self.f('it')\nb.g()", Goes::Spark),
    ] {
      assert_eq!(goes(code), to, "{code}");
    }
  }

  #[test]
  fn following_names_takes_no_time_however_they_refer_to_each_other() {
    let started = std::time::Instant::now();
    // Each is twice the one before.
    let doubled: String = (1..60).map(|n| format!("a{n} = a{} + a{}\n", n - 1, n - 1)).collect();
    assert_eq!(used(&format!("a0 = 'x'\n{doubled}use(a59)")).len(), 1);
    // Each calls the next, once and then ten times.
    let calls = |times: usize| -> String {
      (0..20).map(|n| format!("def f{n}(a):\n{}", format!("  f{}(a)\n", n + 1).repeat(times))).collect()
    };
    assert_eq!(used(&format!("{}def f20(a):\n  use(a)\nf0('x')", calls(1))), ["x"]);
    assert_eq!(used(&format!("{}def f20(a):\n  use(a)\nf0('x')", calls(10))).len(), 1);
    // Two that are set to each other.
    assert_eq!(used("a = b + 'x'\nb = a + 'y'\nuse(a)"), ["{yx"]);
    // Each is made of the next, or a list of a list.
    let many: String = (0..5000).map(|n| format!("t{n} = f'x{{t{}}}'\n", n + 1)).collect();
    assert_eq!(used(&format!("{many}t5000 = 'y'\nuse(t4999)")), ["xy"]);
    assert!(used(&format!("{many}t5000 = 'y'\nuse(t0)"))[0].contains(MADE));
    let nested = format!("for a in {}['x']{}:\n  use(a)", "sorted(".repeat(5000), ")".repeat(5000));
    assert_eq!(used(&nested), ["{"]);
    read("a = [b for c, d) in e]");
    read(&"(".repeat(50_000));
    read(&format!("for {}a{} in b:\n  pass", "(".repeat(5000), ")".repeat(5000)));
    // Lists that are each twice the one before, or in each other.
    for first in ["['x']", "[]"] {
      let doubled: String = (1..60).map(|n| format!("a{n} = [*a{}, *a{}]\n", n - 1, n - 1)).collect();
      assert_eq!(used(&format!("a0 = {first}\n{doubled}for a in a59 + a59:\n  use(a)")).len(), 1);
    }
    assert_eq!(used("b = ['x', *a, *a]\na = [*b, *b]\nfor c in a:\n  use(c)"), ["x", "{"]);
    // A dictionary that's made of itself, as `%run` can have set it before, or of many others.
    assert_eq!(used("a = {'k': a['k'], 'm': 'x'}\nuse(a['k'] + a['m'])"), ["{x"]);
    assert_eq!(used("for a in [{'k': a['k']}, {'k': 'x'}]:\n  use(a['k'])"), ["{", "x"]);
    assert_eq!(used("a = {'k': b['k']}\nb = {'k': a['k']}\nuse(b['k'])"), ["{"]);
    let many: String = (0..5000).map(|n| format!("t{n} = {{'k': t{}['k']}}\n", n + 1)).collect();
    assert_eq!(used(&format!("{many}t5000 = {{'k': 'x'}}\nuse(t0['k'])")), ["{"]);
    let loops: String = (1..20)
      .map(|n| format!("{}for a{n} in [{}]:\n", " ".repeat(n), format!("{{'k': a{}['k']}}, ", n - 1).repeat(150)))
      .collect();
    assert_eq!(used(&format!("for a0 in [{{'k': 'x'}}]:\n{loops}{}use(a19['k'])", " ".repeat(20))), ["{"]);
    // One of many, in one of many, in one of many.
    let many = |of: &str| format!("[{}]", format!("{{'k': {of}}}, ").repeat(150));
    let loops = format!("for a in {}:\n  for b in {}:\n    for c in {}:\n", many("'x'"), many("a"), many("b"));
    assert_eq!(used(&format!("{loops}      use(c['k']['k']['k'])")), ["{"]);
    // One name set over and over, and many that are one of too many.
    let again: String = (0..400).map(|n| format!("a = 'x{n}'\nrun(a)\n")).collect();
    assert_eq!(used(&format!("{again}use(a)")), ["x399"]);
    let all: String = (0..150).map(|n| format!("('x{n}', '{n}'), ")).collect();
    assert_eq!(used(&format!("for a, b in [{all}]:\n  use(a + b)")).len(), 150);
    let each = used(&format!("for a, n in [{all}]:\n  for b, m in [{all}]:\n    use(a + b)"));
    assert!(each.len() == 150 && each.iter().all(|text| text.ends_with(MADE)));
    assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
  }
}

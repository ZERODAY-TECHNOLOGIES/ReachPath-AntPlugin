// Matches file names against a glob. The time is bounded by the length of the pattern times the length of the name:
// the pattern comes from a model, so it must not be able to stop the server.

const MAX_ALTERNATIVES = 64;

type Token = "one" | "star" | "any" | "folders" | "in folder" | { char: string };

/** Supports *, **, ? and {a,b}. A pattern without a slash matches the file name in any folder. Null when it has too many alternatives. */
export function compileGlob(pattern: string): ((name: string) => boolean) | null {
  const alternatives = expandBraces(pattern.toLowerCase());
  if (!alternatives) return null;
  const compiled = alternatives.map((one) => tokenize(one.includes("/") ? one.replace(/^\.\//, "") : `**/${one}`));
  return (name) => {
    const text = name.toLowerCase();
    return compiled.some((tokens) => matches(tokens, text));
  };
}

function expandBraces(pattern: string): string[] | null {
  const done: string[] = [];
  const todo = [pattern];
  while (todo.length) {
    const next = todo.pop() as string;
    // The innermost group first: it holds no other brace.
    const group = /\{([^{}]*,[^{}]*)\}/.exec(next);
    if (!group) done.push(next);
    else {
      const [whole, inside] = group as unknown as [string, string];
      for (const option of inside.split(",")) todo.push(next.slice(0, group.index) + option + next.slice(group.index + whole.length));
    }
    if (done.length + todo.length > MAX_ALTERNATIVES) return null;
  }
  return done;
}

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**/", i)) {
      tokens.push("folders", "in folder");
      i += 3;
    } else if (glob.startsWith("**", i)) {
      tokens.push("any");
      i += 2;
    } else {
      // A whole character, as in the name: an emoji takes two places in a string.
      const char = String.fromCodePoint(glob.codePointAt(i) as number);
      tokens.push(char === "*" ? "star" : char === "?" ? "one" : { char });
      i += char.length;
    }
  }
  return tokens;
}

/** Follows every possible position in the pattern at once, so nothing is ever tried again. */
function matches(tokens: readonly Token[], name: string): boolean {
  let current = new Uint8Array(tokens.length + 1);
  const enter = (at: number, set: Uint8Array) => {
    for (let i = at; !set[i]; ) {
      set[i] = 1;
      const token = tokens[i];
      if (token === "star" || token === "any") i += 1;
      else if (token === "folders") i += 2;
      else return;
    }
  };
  enter(0, current);
  for (const char of name) {
    const next = new Uint8Array(tokens.length + 1);
    let alive = false;
    for (let i = 0; i < tokens.length; i++) {
      if (!current[i]) continue;
      const token = tokens[i] as Token;
      let to = -1;
      if (token === "any") to = i;
      else if (token === "star") to = char === "/" ? -1 : i;
      else if (token === "one") to = char === "/" ? -1 : i + 1;
      else if (token === "folders") to = char === "/" ? -1 : i + 1;
      else if (token === "in folder") to = char === "/" ? i - 1 : i;
      else if (token.char === char) to = i + 1;
      if (to < 0) continue;
      enter(to, next);
      alive = true;
    }
    if (!alive) return false;
    current = next;
  }
  return current[tokens.length] === 1;
}

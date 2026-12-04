const tokenPattern =
  /(?<string>"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\\n])*`?)|(?<keyword>\b(?:export|import|from|function|const|let|var|return|if|else|for|while|class|new|async|await|throw|try|catch|def|fn|pub|func|struct|type|interface)\b)|(?<literal>\b(?:true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)\b)|(?<call>\b[A-Za-z_$][\w$]*(?=\s*\())/;
const slashTokens = new RegExp(/(?<comment>\/\/[^\n]*)/.source + "|" + tokenPattern.source, "g");
const hashTokens = new RegExp(/(?<comment>#[^\n]*)/.source + "|" + tokenPattern.source, "g");

// Lightweight lexical colour for common code tokens. All source stays literal text.
export function colourCode(node, source, path) {
  const hashComments = /\.(?:py|rb|sh|bash|ya?ml|toml)$/i.test(path);
  if ((!hashComments && !/\.(?:[cm]?[jt]sx?|json|css|rs|go|java|swift|c|h|cpp|cs)$/i.test(path)) || source.length > 120000) {
    node.textContent = source;
    return node;
  }
  const tokens = hashComments ? hashTokens : slashTokens;
  const parts = document.createDocumentFragment();
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    const value = match[0];
    parts.append(source.slice(end, match.index));
    const span = document.createElement("span");
    const kind = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
    span.className = "syntax-" + kind;
    span.textContent = value;
    parts.append(span);
    end = match.index + value.length;
  }
  parts.append(source.slice(end));
  node.replaceChildren(parts);
  return node;
}

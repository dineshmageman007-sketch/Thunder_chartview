"""Pine Script lexer with indentation tracking (INDENT/DEDENT) and version detection."""

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass
class Token:
    type: str
    value: str
    line: int
    col: int


class PineSyntaxError(Exception):
    def __init__(self, message: str, line: int = 1, col: int = 1) -> None:
        super().__init__(message)
        self.message = message
        self.line = line
        self.col = col


KEYWORDS = {
    "if", "else", "for", "to", "by", "in", "while", "switch",
    "var", "varip", "import", "as", "export", "type", "method",
    "true", "false", "na", "and", "or", "not",
    "int", "float", "bool", "string", "color", "series", "simple", "const",
}

MULTI_OPS = (":=", "+=", "-=", "*=", "/=", "%=", "==", "!=", "<=", ">=", "=>")
SINGLE_OPS = set("+-*/%<>=?:.,()[]{}")


def tokenize(source: str) -> tuple[int, list[Token]]:
    version = 5
    m_ver = re.search(r"//@version=(\d+)", source)
    if m_ver:
        version = int(m_ver.group(1))

    tokens: list[Token] = []
    indent_stack = [0]
    paren_depth = 0
    in_continuation = False
    CONT_OPS = {
        "+", "-", "*", "/", "%", "and", "or", "not", "?", ":", ",",
        "=", ":=", "+=", "-=", "*=", "/=", "%=", "==", "!=", "<", ">", "<=", ">=",
    }
    LEAD_CONT_OPS = ("+", "*", "/", "%", "and", "or", "?", ":", "==", "!=", "<=", ">=", "<", ">")

    lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    line_idx = 0
    num_lines = len(lines)
    while line_idx < num_lines:
        line_no = line_idx + 1
        raw_line = lines[line_idx]
        stripped_comment = _strip_comment(raw_line)
        if not stripped_comment.strip():
            line_idx += 1
            continue

        expanded = stripped_comment.expandtabs(4)
        lstrip_line = expanded.lstrip(" ")
        indent = len(expanded) - len(lstrip_line)

        is_leading_cont = False
        if paren_depth == 0 and not in_continuation and tokens and tokens[-1].type == "NEWLINE":
            if indent % 4 != 0:
                is_leading_cont = True
            elif indent > indent_stack[-1]:
                for lop in LEAD_CONT_OPS:
                    if lstrip_line.startswith(lop) and (
                        not lop.isalpha() or len(lstrip_line) == len(lop) or not lstrip_line[len(lop)].isalnum()
                    ):
                        is_leading_cont = True
                        break
            if is_leading_cont:
                tokens.pop()

        if paren_depth == 0 and not in_continuation and not is_leading_cont:
            if indent > indent_stack[-1]:
                indent_stack.append(indent)
                tokens.append(Token("INDENT", "", line_no, 1))
            else:
                while indent < indent_stack[-1]:
                    indent_stack.pop()
                    tokens.append(Token("DEDENT", "", line_no, 1))
                if indent != indent_stack[-1]:
                    raise PineSyntaxError("Inconsistent indentation", line_no, indent + 1)

        i = indent
        n = len(expanded)
        while i < n:
            ch = expanded[i]
            if ch in " \t":
                i += 1
                continue

            col = i + 1
            if ch == "#":
                m = re.match(r"#[0-9a-fA-F]{6,8}", expanded[i:])
                if not m:
                    raise PineSyntaxError("Invalid hex color literal", line_no, col)
                tokens.append(Token("COLOR", m.group(0), line_no, col))
                i += len(m.group(0))
                continue

            # String literal (supports multi-line Pine strings)
            if ch in ('"', "'"):
                quote = ch
                j = i + 1
                buf: list[str] = []
                closed = False
                start_line_no = line_no
                while True:
                    while j < n:
                        c = expanded[j]
                        if c == "\\" and j + 1 < n:
                            nxt = expanded[j + 1]
                            buf.append("\n" if nxt == "n" else nxt)
                            j += 2
                            continue
                        if c == quote:
                            closed = True
                            j += 1
                            break
                        buf.append(c)
                        j += 1
                    if closed:
                        break
                    line_idx += 1
                    if line_idx >= num_lines:
                        raise PineSyntaxError("Unterminated string literal", start_line_no, col)
                    buf.append("\n")
                    line_no = line_idx + 1
                    expanded = _strip_comment_after_str(lines[line_idx], quote).expandtabs(4)
                    n = len(expanded)
                    j = 0
                tokens.append(Token("STRING", "".join(buf), start_line_no, col))
                i = j
                continue

            if ch.isdigit() or (ch == "." and i + 1 < n and expanded[i + 1].isdigit()):
                m = re.match(r"(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?", expanded[i:])
                num_str = m.group(0)
                tokens.append(Token("NUMBER", num_str, line_no, col))
                i += len(num_str)
                continue

            if ch.isalpha() or ch == "_":
                m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", expanded[i:])
                ident = m.group(0)
                tok_type = "KW" if ident in KEYWORDS else "IDENT"
                tokens.append(Token(tok_type, ident, line_no, col))
                i += len(ident)
                continue

            matched_multi = False
            for op in MULTI_OPS:
                if expanded.startswith(op, i):
                    tokens.append(Token("OP", op, line_no, col))
                    i += len(op)
                    matched_multi = True
                    break
            if matched_multi:
                continue

            if ch in SINGLE_OPS:
                if ch in "([":
                    paren_depth += 1
                elif ch in ")]":
                    paren_depth = max(0, paren_depth - 1)
                tokens.append(Token("OP", ch, line_no, col))
                i += 1
                continue

            raise PineSyntaxError(f"Unexpected character: {ch!r}", line_no, col)

        last_tok = tokens[-1] if tokens else None
        in_continuation = bool(last_tok and last_tok.value in CONT_OPS)
        if paren_depth == 0 and not in_continuation:
            tokens.append(Token("NEWLINE", "\n", line_no, len(expanded) + 1))
        line_idx += 1

    while len(indent_stack) > 1:
        indent_stack.pop()
        tokens.append(Token("DEDENT", "", num_lines, 1))
    tokens.append(Token("EOF", "", num_lines + 1, 1))
    return version, tokens


def _strip_comment_after_str(line: str, in_quote: str) -> str:
    i = 0
    while i < len(line):
        ch = line[i]
        if in_quote:
            if ch == "\\" and i + 1 < len(line):
                i += 2
                continue
            if ch == in_quote:
                in_quote = ""
        else:
            if ch in ('"', "'"):
                in_quote = ch
            elif ch == "/" and i + 1 < len(line) and line[i + 1] == "/":
                return line[:i]
        i += 1
    return line


def _strip_comment(line: str) -> str:
    return _strip_comment_after_str(line, "")

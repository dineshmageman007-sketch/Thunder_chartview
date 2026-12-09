"""Recursive-descent AST parser for Pine Script v4/v5/v6."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .lexer import PineSyntaxError, Token


@dataclass
class Node:
    line: int
    col: int


@dataclass
class Program(Node):
    body: list[Node]


@dataclass
class Literal(Node):
    value: Any
    kind: str  # number, string, bool, color, na


@dataclass
class Ident(Node):
    name: str


@dataclass
class Member(Node):
    obj: Node
    attr: str


@dataclass
class Index(Node):
    obj: Node
    index: Node


@dataclass
class UnaryOp(Node):
    op: str
    expr: Node


@dataclass
class BinOp(Node):
    op: str
    left: Node
    right: Node


@dataclass
class Ternary(Node):
    cond: Node
    true_expr: Node
    false_expr: Node


@dataclass
class Call(Node):
    callee: Node
    args: list[Node]
    kwargs: list[tuple[str, Node]]


@dataclass
class Assign(Node):
    target: str
    expr: Node
    is_var: bool = False
    is_reassign: bool = False


@dataclass
class TupleAssign(Node):
    targets: list[str]
    expr: Node


@dataclass
class TupleLiteral(Node):
    items: list[Node]


@dataclass
class TypeDef(Node):
    name: str
    fields: list[tuple[str, Node | None]]


@dataclass
class FieldAssign(Node):
    obj_name: str
    attr: str
    expr: Node


@dataclass
class FuncDef(Node):
    name: str
    params: list[tuple[str, Node | None]]
    body: list[Node]


@dataclass
class IfStmt(Node):
    cond: Node
    then_body: list[Node]
    else_body: list[Node]


@dataclass
class ForStmt(Node):
    var_name: str
    start: Node
    end: Node
    step: Node | None
    body: list[Node]


@dataclass
class ForInStmt(Node):
    targets: list[str]
    iterable: Node
    body: list[Node]


@dataclass
class BlockStmt(Node):
    stmts: list[Node]


@dataclass
class ImportStmt(Node):
    path: str
    alias: str


@dataclass
class WhileStmt(Node):
    cond: Node
    body: list[Node]


@dataclass
class ExprStmt(Node):
    expr: Node


TYPE_KWS = {"int", "float", "bool", "string", "color", "series", "simple", "const", "line", "label", "box", "table", "array", "matrix", "map"}


class Parser:
    def __init__(self, tokens: list[Token]) -> None:
        self.tokens = tokens
        self.pos = 0

    def cur(self) -> Token:
        return self.tokens[self.pos]

    def peek(self, offset: int = 1) -> Token:
        idx = min(self.pos + offset, len(self.tokens) - 1)
        return self.tokens[idx]

    def match(self, ttype: str, val: str | None = None) -> Token | None:
        t = self.cur()
        if t.type == ttype and (val is None or t.value == val):
            self.pos += 1
            return t
        return None

    def expect(self, ttype: str, val: str | None = None) -> Token:
        t = self.cur()
        if t.type == ttype and (val is None or t.value == val):
            self.pos += 1
            return t
        raise PineSyntaxError(f"Expected {val or ttype}, got {t.value or t.type}", t.line, t.col)

    def skip_newlines(self) -> None:
        while self.cur().type == "NEWLINE":
            self.pos += 1

    def parse(self) -> Program:
        body: list[Node] = []
        self.skip_newlines()
        while self.cur().type != "EOF":
            body.append(self.parse_stmt())
            self.skip_newlines()
        return Program(1, 1, body)

    def parse_block(self) -> list[Node]:
        self.expect("INDENT")
        stmts: list[Node] = []
        self.skip_newlines()
        while self.cur().type not in ("DEDENT", "EOF"):
            stmts.append(self.parse_stmt())
            self.skip_newlines()
        self.match("DEDENT")
        return stmts

    def parse_stmt(self) -> Node:
        t = self.cur()

        if t.type == "KW" and t.value == "if":
            return self.parse_if()
        if t.type == "KW" and t.value == "switch":
            return self.parse_switch()
        if t.type == "KW" and t.value == "for":
            return self.parse_for()
        if t.type == "KW" and t.value == "while":
            return self.parse_while()
        if t.type == "KW" and t.value == "type" and self.peek().type == "IDENT":
            return self.parse_typedef()
        if t.type == "KW" and t.value == "import":
            return self.parse_import()
        if t.type == "KW" and t.value == "method":
            self.pos += 1
            return self.parse_funcdef()

        # Tuple destructuring: [a, b] = expr
        if t.type == "OP" and t.value == "[" and self._looks_like_tuple_assign():
            return self.parse_tuple_assign()

        # var / varip or optional type qualifier before assignment
        is_var = False
        if t.type == "KW" and t.value in ("var", "varip"):
            is_var = True
            self.pos += 1
            t = self.cur()

        self._skip_type_prefix()
        t = self.cur()

        # Function definition: name(a, b) => ...
        if t.type == "IDENT" and self.peek().type == "OP" and self.peek().value == "(":
            if self._looks_like_funcdef():
                return self.parse_funcdef()

        # Field reassignment: obj.attr := expr
        if (t.type == "IDENT" and self.peek(1).type == "OP" and self.peek(1).value == "."
                and self.peek(2).type in ("IDENT", "KW") and self.peek(3).type == "OP" and self.peek(3).value in ("=", ":=")):
            obj_name = t.value
            attr_name = self.peek(2).value
            self.pos += 4
            expr = self.parse_expr()
            self.match("NEWLINE")
            return FieldAssign(t.line, t.col, obj_name, attr_name, expr)

        # Assignment / reassignment
        if t.type == "IDENT" and self.peek().type == "OP" and self.peek().value in ("=", ":=", "+=", "-=", "*=", "/=", "%="):
            name = t.value
            self.pos += 1
            op = self.expect("OP").value
            if self.cur().type == "NEWLINE":
                self.pos += 1
                if self.cur().type == "INDENT":
                    block = self.parse_block()
                    expr = block[-1] if block else Literal(t.line, t.col, None, "na")
                else:
                    expr = self.parse_expr()
            else:
                expr = self.parse_expr()
                self.match("NEWLINE")
            if op in ("+=", "-=", "*=", "/=", "%="):
                expr = BinOp(t.line, t.col, op[0], Ident(t.line, t.col, name), expr)
            first_assign = Assign(t.line, t.col, name, expr, is_var=is_var, is_reassign=(op != "="))
            if self.cur().type == "OP" and self.cur().value == ",":
                stmts = [first_assign]
                while self.match("OP", ","):
                    iv = is_var
                    if self.cur().type == "KW" and self.cur().value in ("var", "varip"):
                        iv = True
                        self.pos += 1
                    self._skip_type_prefix()
                    nt = self.cur()
                    if nt.type in ("IDENT", "KW") and self.peek().type == "OP" and self.peek().value in ("=", ":="):
                        nname = nt.value
                        self.pos += 1
                        nop = self.expect("OP").value
                        nexpr = self.parse_expr()
                        stmts.append(Assign(nt.line, nt.col, nname, nexpr, is_var=iv, is_reassign=(nop != "=")))
                self.match("NEWLINE")
                return BlockStmt(t.line, t.col, stmts)
            return first_assign

        expr = self.parse_expr()
        self.match("NEWLINE")
        return ExprStmt(t.line, t.col, expr)


    def _looks_like_tuple_assign(self) -> bool:
        save = self.pos
        try:
            self.pos += 1
            depth = 1
            while depth > 0 and self.cur().type != "EOF":
                if self.cur().type == "OP" and self.cur().value == "[":
                    depth += 1
                elif self.cur().type == "OP" and self.cur().value == "]":
                    depth -= 1
                self.pos += 1
            return self.cur().type == "OP" and self.cur().value == "="
        finally:
            self.pos = save

    def _looks_like_funcdef(self) -> bool:
        save = self.pos
        try:
            self.pos += 2  # skip IDENT (
            depth = 1
            while depth > 0 and self.cur().type != "EOF":
                if self.cur().type == "OP" and self.cur().value == "(":
                    depth += 1
                elif self.cur().type == "OP" and self.cur().value == ")":
                    depth -= 1
                self.pos += 1
            return self.cur().type == "OP" and self.cur().value == "=>"
        finally:
            self.pos = save

    def _skip_type_prefix(self) -> None:
        while True:
            c = self.cur()
            n = self.peek()
            # `series float x`, `simple bool show`, `float x`, `array<box> bx`
            if (c.type in ("IDENT", "KW") and c.value in TYPE_KWS):
                if n.type == "OP" and n.value == "<":
                    save = self.pos
                    self.pos += 2
                    depth = 1
                    while depth > 0 and self.cur().type != "EOF":
                        if self.cur().type == "OP" and self.cur().value == "<":
                            depth += 1
                        elif self.cur().type == "OP" and self.cur().value == ">":
                            depth -= 1
                        self.pos += 1
                    if self.cur().type in ("IDENT", "KW"):
                        continue
                    self.pos = save
                if n.type == "OP" and n.value == "[" and self.peek(2).type == "OP" and self.peek(2).value == "]":
                    if self.peek(3).type in ("IDENT", "KW"):
                        self.pos += 3
                        continue
                if n.type in ("IDENT", "KW") and self.peek(2).type not in ("OP",):
                    self.pos += 1
                    continue
                if n.type in ("IDENT", "KW") and (self.peek(2).type == "OP" and self.peek(2).value in ("=", ":=", ",", ")", "+=", "-=")):
                    self.pos += 1
                    continue
            # Custom UDT or module.Type prefix: `pivotGraphic g` or `zigzag.ZigZag z`
            if c.type == "IDENT":
                if n.type == "OP" and n.value == "." and self.peek(2).type == "IDENT" and self.peek(3).type == "IDENT":
                    self.pos += 3
                    continue
                if n.type == "IDENT" and self.peek(2).type == "OP" and self.peek(2).value in ("=", ":=", ",", ")"):
                    self.pos += 1
                    continue
            break

    def parse_import(self) -> ImportStmt:
        t = self.expect("KW", "import")
        parts = []
        alias = ""
        while self.cur().type not in ("NEWLINE", "EOF"):
            if self.match("KW", "as"):
                if self.cur().type in ("IDENT", "KW"):
                    alias = self.cur().value
                    self.pos += 1
                break
            parts.append(self.cur().value)
            self.pos += 1
        self.match("NEWLINE")
        return ImportStmt(t.line, t.col, "".join(parts), alias)

    def parse_funcdef(self) -> FuncDef:
        t = self.cur()
        if t.type not in ("IDENT", "KW"):
            raise PineSyntaxError(f"Expected function name, got {t.value or t.type}", t.line, t.col)
        self.pos += 1
        self.expect("OP", "(")
        params: list[tuple[str, Node | None]] = []
        while not (self.cur().type == "OP" and self.cur().value == ")"):
            self._skip_type_prefix()
            pt = self.cur()
            if pt.type not in ("IDENT", "KW"):
                raise PineSyntaxError(f"Expected parameter name, got {pt.value or pt.type}", pt.line, pt.col)
            self.pos += 1
            pname = pt.value
            default = None
            if self.match("OP", "="):
                default = self.parse_expr()
            params.append((pname, default))
            if not self.match("OP", ","):
                break
        self.expect("OP", ")")
        self.expect("OP", "=>")
        if self.match("NEWLINE"):
            body = self.parse_block()
        else:
            expr = self.parse_expr()
            self.match("NEWLINE")
            body = [ExprStmt(expr.line, expr.col, expr)]
        return FuncDef(t.line, t.col, t.value, params, body)

    def parse_typedef(self) -> TypeDef:
        t = self.expect("KW", "type")
        name = self.expect("IDENT").value
        self.match("NEWLINE")
        fields: list[tuple[str, Node | None]] = []
        if self.cur().type == "INDENT":
            self.expect("INDENT")
            self.skip_newlines()
            while self.cur().type not in ("DEDENT", "EOF"):
                while self.cur().type == "KW" and self.cur().value in TYPE_KWS:
                    self.pos += 1
                fname = self.expect("IDENT").value
                fdef = None
                if self.match("OP", "="):
                    fdef = self.parse_expr()
                fields.append((fname, fdef))
                self.skip_newlines()
            self.match("DEDENT")
        return TypeDef(t.line, t.col, name, fields)

    def parse_tuple_assign(self) -> TupleAssign:
        t = self.expect("OP", "[")
        targets: list[str] = []
        while not (self.cur().type == "OP" and self.cur().value == "]"):
            targets.append(self.expect("IDENT").value)
            if not self.match("OP", ","):
                break
        self.expect("OP", "]")
        self.expect("OP", "=")
        expr = self.parse_expr()
        self.match("NEWLINE")
        return TupleAssign(t.line, t.col, targets, expr)

    def parse_switch(self) -> SwitchStmt:
        t = self.expect("KW", "switch")
        expr = None
        if self.cur().type != "NEWLINE":
            expr = self.parse_expr()
        self.match("NEWLINE")
        cases: list[tuple[Node | None, list[Node]]] = []
        if self.cur().type == "INDENT":
            self.expect("INDENT")
            self.skip_newlines()
            while self.cur().type not in ("DEDENT", "EOF"):
                if self.match("OP", "=>"):
                    cond = None
                else:
                    cond = self.parse_expr()
                    self.expect("OP", "=>")
                if self.match("NEWLINE"):
                    body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
                else:
                    body = [self.parse_stmt()]
                cases.append((cond, body))
                self.skip_newlines()
            self.match("DEDENT")
        return SwitchStmt(t.line, t.col, expr, cases)

    def parse_if(self) -> IfStmt:
        t = self.expect("KW", "if")
        cond = self.parse_expr()
        self.match("NEWLINE")
        then_body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
        else_body: list[Node] = []
        self.skip_newlines()
        if self.match("KW", "else"):
            if self.cur().type == "KW" and self.cur().value == "if":
                else_body = [self.parse_if()]
            else:
                self.match("NEWLINE")
                else_body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
        return IfStmt(t.line, t.col, cond, then_body, else_body)

    def parse_for(self) -> Node:
        t = self.expect("KW", "for")
        if self.match("OP", "["):
            targets: list[str] = []
            while not (self.cur().type == "OP" and self.cur().value == "]"):
                targets.append(self.expect("IDENT").value)
                if not self.match("OP", ","):
                    break
            self.expect("OP", "]")
            self.expect("KW", "in")
            iterable = self.parse_expr()
            self.match("NEWLINE")
            body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
            return ForInStmt(t.line, t.col, targets, iterable, body)
        var_name = self.expect("IDENT").value
        if self.match("KW", "in"):
            iterable = self.parse_expr()
            self.match("NEWLINE")
            body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
            return ForInStmt(t.line, t.col, [var_name], iterable, body)
        self.expect("OP", "=")
        start = self.parse_expr()
        self.expect("KW", "to")
        end = self.parse_expr()
        step = None
        if self.match("KW", "by"):
            step = self.parse_expr()
        self.match("NEWLINE")
        body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
        return ForStmt(t.line, t.col, var_name, start, end, step, body)

    def parse_while(self) -> WhileStmt:
        t = self.expect("KW", "while")
        cond = self.parse_expr()
        self.match("NEWLINE")
        body = self.parse_block() if self.cur().type == "INDENT" else [self.parse_stmt()]
        return WhileStmt(t.line, t.col, cond, body)

    # Expression precedence
    def parse_expr(self) -> Node:
        return self.parse_ternary()

    def parse_ternary(self) -> Node:
        cond = self.parse_or()
        if self.match("OP", "?"):
            t_expr = self.parse_expr()
            self.expect("OP", ":")
            f_expr = self.parse_expr()
            return Ternary(cond.line, cond.col, cond, t_expr, f_expr)
        return cond

    def parse_or(self) -> Node:
        left = self.parse_and()
        while self.match("KW", "or"):
            right = self.parse_and()
            left = BinOp(left.line, left.col, "or", left, right)
        return left

    def parse_and(self) -> Node:
        left = self.parse_eq()
        while self.match("KW", "and"):
            right = self.parse_eq()
            left = BinOp(left.line, left.col, "and", left, right)
        return left

    def parse_eq(self) -> Node:
        left = self.parse_cmp()
        while self.cur().type == "OP" and self.cur().value in ("==", "!="):
            op = self.expect("OP").value
            right = self.parse_cmp()
            left = BinOp(left.line, left.col, op, left, right)
        return left

    def parse_cmp(self) -> Node:
        left = self.parse_add()
        while self.cur().type == "OP" and self.cur().value in ("<", ">", "<=", ">="):
            op = self.expect("OP").value
            right = self.parse_add()
            left = BinOp(left.line, left.col, op, left, right)
        return left

    def parse_add(self) -> Node:
        left = self.parse_mul()
        while self.cur().type == "OP" and self.cur().value in ("+", "-"):
            op = self.expect("OP").value
            right = self.parse_mul()
            left = BinOp(left.line, left.col, op, left, right)
        return left

    def parse_mul(self) -> Node:
        left = self.parse_unary()
        while self.cur().type == "OP" and self.cur().value in ("*", "/", "%"):
            op = self.expect("OP").value
            right = self.parse_unary()
            left = BinOp(left.line, left.col, op, left, right)
        return left

    def parse_unary(self) -> Node:
        t = self.cur()
        if t.type == "OP" and t.value in ("-", "+"):
            self.pos += 1
            return UnaryOp(t.line, t.col, t.value, self.parse_unary())
        if t.type == "KW" and t.value == "not":
            self.pos += 1
            return UnaryOp(t.line, t.col, "not", self.parse_unary())
        return self.parse_postfix()


    def _looks_like_generic_call(self) -> bool:
        save = self.pos
        try:
            self.pos += 1
            depth = 1
            steps = 0
            while depth > 0 and self.cur().type != "EOF" and steps < 10:
                if self.cur().type == "OP" and self.cur().value == "<":
                    depth += 1
                elif self.cur().type == "OP" and self.cur().value == ">":
                    depth -= 1
                self.pos += 1
                steps += 1
            return depth == 0 and self.cur().type == "OP" and self.cur().value == "("
        finally:
            self.pos = save

    def parse_postfix(self) -> Node:
        node = self.parse_primary()
        while True:
            if self.match("OP", "."):
                attr_tok = self.cur()
                if attr_tok.type not in ("IDENT", "KW"):
                    raise PineSyntaxError("Expected attribute name after '.'", attr_tok.line, attr_tok.col)
                self.pos += 1
                node = Member(node.line, node.col, node, attr_tok.value)
            elif self.cur().type == "OP" and self.cur().value == "<" and self._looks_like_generic_call():
                self.pos += 1
                depth = 1
                while depth > 0 and self.cur().type != "EOF":
                    if self.cur().type == "OP" and self.cur().value == "<":
                        depth += 1
                    elif self.cur().type == "OP" and self.cur().value == ">":
                        depth -= 1
                    self.pos += 1
                continue
            elif self.match("OP", "("):
                args: list[Node] = []
                kwargs: list[tuple[str, Node]] = []
                while not (self.cur().type == "OP" and self.cur().value == ")"):
                    if self.cur().type in ("IDENT", "KW") and self.peek().type == "OP" and self.peek().value == "=":
                        k = self.cur().value
                        self.pos += 2
                        v = self.parse_expr()
                        kwargs.append((k, v))
                    else:
                        args.append(self.parse_expr())
                    if not self.match("OP", ","):
                        break
                self.expect("OP", ")")
                node = Call(node.line, node.col, node, args, kwargs)
            elif self.match("OP", "["):
                idx = self.parse_expr()
                self.expect("OP", "]")
                node = Index(node.line, node.col, node, idx)
            else:
                break
        return node

    def parse_primary(self) -> Node:
        t = self.cur()
        if t.type == "NUMBER":
            self.pos += 1
            val = float(t.value) if ("." in t.value or "e" in t.value.lower()) else int(t.value)
            return Literal(t.line, t.col, val, "number")
        if t.type == "STRING":
            self.pos += 1
            return Literal(t.line, t.col, t.value, "string")
        if t.type == "COLOR":
            self.pos += 1
            return Literal(t.line, t.col, t.value, "color")
        if t.type == "KW":
            if t.value == "if":
                return self.parse_if()
            if t.value == "switch":
                return self.parse_switch()
            if t.value == "true":
                self.pos += 1
                return Literal(t.line, t.col, True, "bool")
            if t.value == "false":
                self.pos += 1
                return Literal(t.line, t.col, False, "bool")
            if t.value == "na":
                self.pos += 1
                if self.cur().type == "OP" and self.cur().value == "(":
                    return Ident(t.line, t.col, "na")
                return Literal(t.line, t.col, None, "na")
            if t.value in TYPE_KWS or t.value == "type":
                self.pos += 1
                return Ident(t.line, t.col, t.value)
        if t.type == "IDENT":
            self.pos += 1
            return Ident(t.line, t.col, t.value)
        if self.match("OP", "["):
            items: list[Node] = []
            while not (self.cur().type == "OP" and self.cur().value == "]"):
                items.append(self.parse_expr())
                if not self.match("OP", ","):
                    break
            self.expect("OP", "]")
            return TupleLiteral(t.line, t.col, items)
        if self.match("OP", "("):
            expr = self.parse_expr()
            self.expect("OP", ")")
            return expr
        raise PineSyntaxError(f"Unexpected token: {t.value or t.type}", t.line, t.col)


@dataclass
class SwitchStmt(Node):
    expr: Node | None
    cases: list[tuple[Node | None, list[Node]]]

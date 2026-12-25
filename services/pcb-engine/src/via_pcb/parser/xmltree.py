"""A small, strict XML reader for board files (syntax only, no PCB semantics).

It exists instead of ``xml.etree`` because uploads are untrusted and errors have to name a line: a file that
declares entities is refused (that is what "billion laughs" files do), nothing outside the file is ever read (a
``<!DOCTYPE ... SYSTEM "eagle.dtd">`` is accepted and not followed) and nesting is limited. The tree is built
without recursion.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from typing import Any
from xml.parsers import expat

#: Board formats nest about ten levels deep.
MAX_DEPTH = 64


class XMLParseError(ValueError):
    """The text isn't XML that VIA reads; the message says where and why."""


class XMLNode:
    """An element: its name, attributes and child elements, the text directly in it and the line it starts on.
    ``data`` is free for a reader that folds the element into something smaller."""

    __slots__ = ("attrs", "children", "data", "line", "tag", "text")

    def __init__(self, tag: str, attrs: dict[str, str], line: int) -> None:
        self.tag = tag
        self.attrs = attrs
        self.line = line
        self.children: list[XMLNode] = []
        self.text = ""
        self.data: Any = None

    def child(self, tag: str) -> XMLNode | None:
        return next((c for c in self.children if c.tag == tag), None)

    def within(self, *path: str) -> Iterator[XMLNode]:
        """The elements reached by going through ``path``, e.g. ``board.within("signals", "signal")``."""
        if not path:
            yield self
            return
        for c in self.children:
            if c.tag == path[0]:
                yield from c.within(*path[1:])


def parse_xml(data: bytes, fold: Mapping[str, Callable[[XMLNode], None]] | None = None) -> XMLNode:
    """The file's top-level element. ``fold`` has a function per tag that is called when such an element is complete,
    to make it smaller while the rest is still being read (an element takes up some ten times its text). A namespace
    prefix isn't part of a tag here: ``<ipc:Pad>`` is a "Pad"."""
    folds = fold or {}
    parser = expat.ParserCreate()
    parser.buffer_text = True
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    top: list[XMLNode] = []
    stack: list[XMLNode] = []
    texts: list[list[str]] = []

    def start(tag: str, attrs: dict[str, str]) -> None:
        if len(stack) >= MAX_DEPTH:
            raise XMLParseError(f"line {parser.CurrentLineNumber}: nested too deeply")
        node = XMLNode(tag.rpartition(":")[2] if ":" in tag else tag, attrs, parser.CurrentLineNumber)
        (stack[-1].children if stack else top).append(node)
        stack.append(node)
        texts.append([])

    def end(_: str) -> None:
        node = stack.pop()
        node.text = "".join(texts.pop())
        if node.tag in folds:
            folds[node.tag](node)

    def characters(text: str) -> None:
        texts[-1].append(text)

    def entity(*_: object) -> None:
        raise XMLParseError(f"line {parser.CurrentLineNumber}: entity declarations aren't allowed")

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = characters
    parser.EntityDeclHandler = entity
    try:
        parser.Parse(data, True)
    except expat.ExpatError as exc:
        raise XMLParseError(f"line {exc.lineno}: {expat.ErrorString(exc.code)}") from None
    except (LookupError, UnicodeError) as exc:  # an encoding expat or Python doesn't know
        raise XMLParseError(str(exc)) from None
    return top[0]

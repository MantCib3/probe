'use strict';

const parse5 = require('parse5');
const { adapter } = require('parse5-htmlparser2-tree-adapter');
const { parseDocument } = require('htmlparser2');
const { isTag } = require('domhandler');
const { textContent, uniqueSort } = require('domutils');
const cssSelect = require('css-select');
const cssWhat = require('css-what');

// Replace this shim with Cheerio when its release uses the patched parser dependencies.
function load(html, options = {}) {
  const xmlMode = !!options.xmlMode;
  const document = xmlMode
    ? parseDocument(html, { xmlMode: true })
    : parse5.parse(html, { treeAdapter: adapter });
  let hasTemplate = false;

  function walk(roots, match, firstOnly = false) {
    const matches = [];
    const stack = roots.slice().reverse();
    while (stack.length) {
      const node = stack.pop();
      if (isTag(node)) {
        if (node.name === 'template') hasTemplate = true;
        if (match(node)) {
          matches.push(node);
          if (firstOnly) break;
        }
      }
      if (node.children) {
        for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
      }
    }
    return matches;
  }

  walk(document.children, () => false);

  function compile(selector, context) {
    const normal = cssSelect.compile(selector, { xmlMode }, context);
    if (xmlMode || !hasTemplate || !selector.includes(':has(')) return normal;

    // css-select 7 skips template fragments in :has(); Cheerio searched them.
    const tokens = cssWhat.parse(selector);
    const options = { xmlMode, pseudos: {} };
    let counter = 0;
    function replaceHas(groups) {
      for (const group of groups) {
        for (const token of group) {
          if (!Array.isArray(token.data)) continue;
          replaceHas(token.data);
          if (token.name !== 'has') continue;
          const inner = token.data;
          const name = `probe-has-${counter++}`;
          const relative = inner.some(group => group.some(part =>
            ['descendant', 'child', 'parent', 'sibling', 'adjacent', 'column-combinator'].includes(part.type)));
          const context = [];
          let match;
          options.pseudos[name] = node => {
            context[0] = node;
            match ||= cssSelect._compileUnsafe(structuredClone(inner),
              { ...options, relativeSelector: true, cacheResults: false }, relative ? context : undefined);
            const roots = (node.children || []).slice();
            if (match.shouldTestNextSiblings) {
              for (let sibling = node.next; sibling; sibling = sibling.next) roots.push(sibling);
            }
            return walk(roots, match, true).length > 0;
          };
          token.name = name;
          token.data = null;
        }
      }
    }
    replaceHas(tokens);
    return cssSelect.compile(tokens, options, context);
  }

  function collection(items) {
    const result = new Collection();
    for (const item of items) result.push(item);
    return result;
  }

  class Collection extends Array {
    static get [Symbol.species]() { return Array; }

    first() { return collection(this.slice(0, 1)); }
    toArray() { return Array.from(this); }
    get(index) { return index === undefined ? this.toArray() : this.at(index); }
    attr(name) {
      const element = this[0];
      return element && isTag(element) ? element.attribs[xmlMode ? name : name.toLowerCase()] : undefined;
    }
    text() { return textContent(this.toArray()); }
    contents() { return collection(this.flatMap(node => node.children || [])); }
    children(selector) {
      const children = this.flatMap(node => node.children || []).filter(isTag);
      const match = selector && compile(selector);
      return collection(uniqueSort(match ? children.filter(match) : children));
    }
    each(fn) {
      for (let i = 0; i < this.length; i++) {
        if (fn.call(this[i], i, this[i]) === false) break;
      }
      return this;
    }
    map(fn) {
      const values = [];
      this.each((i, node) => {
        const value = fn.call(node, i, node);
        if (value != null) values.push(...(Array.isArray(value) ? value : [value]));
      });
      return collection(values);
    }
    filter(fn) {
      return collection(Array.prototype.filter.call(this, (node, i) => fn.call(node, i, node)));
    }
    find(selector) {
      const children = this.flatMap(node => node.children || []).filter(isTag);
      return collection(uniqueSort(walk(children, compile(selector, children))));
    }
    closest(selector) {
      const matches = [];
      const match = compile(selector);
      for (const node of this) {
        for (let current = node; current && isTag(current); current = current.parent) {
          if (match(current)) {
            matches.push(current);
            break;
          }
        }
      }
      return collection(uniqueSort(matches));
    }
    parents(selector) {
      let matches = [];
      for (const node of this) {
        for (let parent = node.parent; parent && parent.type !== 'root'; parent = parent.parent) {
          matches.push(parent);
        }
      }
      if (selector) {
        const match = compile(selector);
        matches = matches.filter(match);
      }
      if (this.length > 1 && matches.length > 1) matches = uniqueSort(matches).reverse();
      return collection(matches);
    }
    nextUntil(selector) {
      const matches = [];
      const match = compile(selector);
      for (const node of this) {
        for (let next = node.next; next; next = next.next) {
          if (!isTag(next)) continue;
          if (match(next)) break;
          matches.push(next);
        }
      }
      return collection(uniqueSort(matches));
    }
  }

  function query(selector) {
    if (typeof selector === 'string') {
      return collection(walk(document.children, compile(selector, document)));
    }
    if (selector == null) return new Collection();
    return collection(Array.isArray(selector) ? selector : [selector]);
  }
  query.text = () => textContent(document);
  return query;
}

module.exports = { load };

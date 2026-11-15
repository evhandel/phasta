// Layout surfaces shared by the VM tests of the telemetry viewer.
class LayoutElement {
  dataset = {};
  attributes = new Map();
  style = {setProperty(name, value) { this[name] = value; }};
  defaultValue = '110';

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  querySelector(selector) {
    if (selector === '.resize-divider') return this.children.find(el => el.className === 'resize-divider');
    this.parts ??= new Map();
    if (!this.parts.has(selector)) this.parts.set(selector, new this.constructor());
    return this.parts.get(selector);
  }
}

function layoutContext(context) {
  context.matchMedia = () => ({matches: false});
  context.document.body = context.document.createElement('body');
  context.document.addEventListener = () => {};
  return context;
}

module.exports = {LayoutElement, layoutContext};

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

// Lap chips: open a letter's popover, pick a session or lap in it; the laps on screen come from the chips' data-lap.
function openChip(get, side) {
  const popover = get('lapPopover');
  if (!(popover.hidden === false && popover.dataset.lane === side.toLowerCase())) get('lapChip' + side).events.click();
  return popover;
}
function pickLap(get, side, id) {
  openChip(get, side);
  const option = get('lapPopoverLaps').children.find(node => node.dataset.lap === id);
  if (!option) throw new Error(`lap ${id} is not offered for ${side}`);
  option.events.click();
}
function pickSession(get, side, sessionId) {
  openChip(get, side);
  get('lapPopoverSession').change(sessionId);
}
const shownLaps = get => ['A', 'B', 'C', 'D'].map(side => get('lapChip' + side).dataset.lap).filter(Boolean);

module.exports = {LayoutElement, layoutContext, openChip, pickLap, pickSession, shownLaps};

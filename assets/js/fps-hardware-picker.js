const normalize = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function hardwarePicker(field, hardware, emptyLabel) {
  const picker = field.parentElement;
  const input = picker.querySelector('[role="combobox"]');
  const menu = picker.querySelector('.hardware-menu');
  const list = picker.querySelector('[role="listbox"]');
  const empty = picker.querySelector('.hardware-empty');
  const options = [{ name: '', label: emptyLabel }, ...hardware].map(({ name, vendor, label = name }, index) => {
    const item = document.createElement('div');
    item.id = `${list.id}-${index}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    item.textContent = label;
    if (vendor) {
      const brand = document.createElement('small');
      brand.textContent = vendor;
      item.append(' ', brand);
    }
    return { name, item, search: normalize(`${vendor || ''} ${label}`) };
  });
  const names = new Set(options.map(({ name }) => name));
  let matches = [];
  let active = -1;

  function close() {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    input.value = field.value;
  }

  function setValue(value) {
    if (!names.has(value)) return;
    field.value = value;
    close();
  }

  function show(query = '') {
    const terms = normalize(query).split(' ');
    matches[active]?.item.setAttribute('aria-selected', 'false');
    active = -1;
    input.removeAttribute('aria-activedescendant');
    matches = options.filter(({ search }) => terms.every((term) => search.includes(term)));
    list.replaceChildren(...matches.map(({ item }) => item));
    menu.hidden = false;
    menu.scrollTop = 0;
    list.hidden = !matches.length;
    input.setAttribute('aria-expanded', String(matches.length > 0));
    empty.textContent = matches.length ? '' : 'No matches';
  }

  function select(option) {
    const changed = field.value !== option.name;
    setValue(option.name);
    if (changed) field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function open() {
    if (!menu.hidden) return;
    show();
    input.select();
  }

  input.addEventListener('focus', open);
  input.addEventListener('click', open);
  input.addEventListener('input', () => show(input.value));
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open();
      if (!matches.length) return;
      matches[active]?.item.setAttribute('aria-selected', 'false');
      if (event.key === 'ArrowDown') active = Math.min(active + 1, matches.length - 1);
      else active = active === -1 ? matches.length - 1 : Math.max(active - 1, 0);
      const { item } = matches[active];
      item.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', item.id);
      item.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter' && !menu.hidden) {
      event.preventDefault();
      const option = matches[active] ?? (matches.length === 1 ? matches[0] : null);
      if (option) select(option);
    }
  });

  list.addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('click', (event) => {
    const item = event.target.closest('[role="option"]');
    const option = matches.find((match) => match.item === item);
    if (option) select(option);
  });

  return setValue;
}

/**
 * The Part Studio's lists as a person sees them: the Feature list's rows in order with their visible state, and the
 * Parts list's rows. A row's state is what the list shows for it: suppressed, hidden, rolled back (below the rollback
 * bar) or an error.
 */

/** The Feature list's rows, below its default geometry, in order. */
export async function readFeatures(page) {
  const list = page.getByRole('region', { name: 'Features', exact: true }).locator('ol').first();
  if (!(await list.count())) return null;
  return list.evaluate(element =>
    [...element.children]
      .filter(item => item.tagName === 'LI' && !item.classList.contains('cad-feature-end-drop'))
      .map(item => {
        const button = item.querySelector(':scope > button');
        const name =
          [...(button?.querySelectorAll(':scope > span:not([aria-hidden])') ?? [])]
            .find(span => !span.getAttribute('role'))
            ?.textContent?.trim() ?? null;
        // The row's state shows as its styling, its eye and its warning; these are the classes that draw it.
        const state = [];
        if (item.classList.contains('cad-feature-suppressed')) state.push('suppressed');
        if (item.classList.contains('cad-feature-hidden') || item.querySelector(':scope > button[aria-label="Show"]')) state.push('hidden');
        if (item.classList.contains('cad-feature-rolled-back')) state.push('rolled back');
        if (item.classList.contains('cad-feature-broken') || button?.querySelector('[role=img][aria-label="Error"]')) state.push('error');
        // What hovering a broken row says, as its warning's tooltip.
        const message = button?.querySelector('[role=img][aria-label="Error"]')?.getAttribute('title') ?? null;
        return { name, ...(item.classList.contains('cad-folder-row') && { folder: true }), state, ...(message && { message }) };
      })
  );
}

/** The Parts list's rows in order, each with whether its eye hides it. */
export async function readParts(page) {
  const list = page.getByRole('list', { name: 'Parts', exact: true });
  if (!(await list.count())) return null;
  return list.getByRole('listitem').evaluateAll(items =>
    items.flatMap(item => {
      const button = item.querySelector(':scope > button:not(.cad-part-eye)');
      const name = button?.querySelector('span:not([aria-hidden]):not([role])')?.textContent?.trim();
      if (!name) return [];
      // The eye is named for what it does: "Show <name>" on a hidden row.
      const eye = [...item.querySelectorAll(':scope > button')].find(candidate =>
        /^(Show|Hide) /.test(candidate.getAttribute('aria-label') ?? '')
      );
      return [{ name, hidden: eye?.getAttribute('aria-label') === `Show ${name}` }];
    })
  );
}

const rowOf = wanted => (typeof wanted === 'string' ? { name: wanted } : wanted);

/**
 * Compares list rows in order. A wanted row is a name, or `{ name, state }` / `{ name, hidden }`; only the fields it
 * gives are compared, but the row count and every name must match, so an extra or missing row fails.
 */
export function checkRows(label, wanted, actual) {
  if (!Array.isArray(actual)) return [`studio/${label}: wanted ${wanted.length} rows, got no list`];
  const failures = [];
  const names = rows => rows.map(row => rowOf(row).name);
  if (JSON.stringify(names(wanted)) !== JSON.stringify(names(actual)))
    failures.push(`studio/${label}: wanted rows ${JSON.stringify(names(wanted))}, got ${JSON.stringify(names(actual))}`);
  else
    for (const [index, row] of wanted.map(rowOf).entries()) {
      const got = actual[index];
      if (row.state && JSON.stringify([...row.state].sort()) !== JSON.stringify([...got.state].sort()))
        failures.push(`studio/${label}/${row.name}/state: wanted ${JSON.stringify(row.state)}, got ${JSON.stringify(got.state)}`);
      if ('hidden' in row && row.hidden !== got.hidden)
        failures.push(`studio/${label}/${row.name}/hidden: wanted ${row.hidden}, got ${got.hidden}`);
      // A broken row's hover text, exactly; `null` wants none.
      if ('message' in row && (row.message ?? null) !== (got.message ?? null))
        failures.push(
          `studio/${label}/${row.name}/message: wanted ${JSON.stringify(row.message)}, got ${JSON.stringify(got.message ?? null)}`
        );
    }
  return failures;
}

/** The open Part Studio dialog: its feature dialog, not a menu or the Section view panel. */
const openDialog = page => page.locator('[role=dialog]:not([aria-label="Section view"])').last();

/**
 * Every field of the open dialog by its label: a text field as typed (`text`, with any variable or unit kept) and what
 * it comes to (`value`, in mm, degrees or a plain number) when the app works it out; a checkbox as checked or not; a
 * select as the option shown. Null with no dialog open.
 */
export async function readDialogFields(page) {
  const dialog = openDialog(page);
  if (!(await dialog.count())) return null;
  return dialog.evaluate(element => {
    const fields = {};
    const labelOf = control =>
      control.getAttribute('aria-label') ??
      [...(control.labels ?? [])]
        .map(
          label =>
            // The label's own words come first; a unit after the field, as "mm", is a text node of its own.
            [...label.childNodes]
              .filter(node => node.nodeType === Node.TEXT_NODE)
              .map(node => node.textContent.trim())
              .find(Boolean) ?? ''
        )
        .find(Boolean) ??
      null;
    for (const control of element.querySelectorAll('input, select, textarea')) {
      if (control.type === 'hidden' || control.closest('[hidden]')) continue;
      const label = labelOf(control);
      if (!label || label in fields) continue;
      if (control.type === 'checkbox' || control.type === 'radio') fields[label] = control.checked;
      else if (control.tagName === 'SELECT') fields[label] = control.selectedOptions[0]?.textContent?.trim() ?? null;
      else {
        const value = control.getAttribute('data-value');
        fields[label] = { text: control.value, ...(value !== null && { value: Number(value) }) };
      }
    }
    return fields;
  });
}

/** The selection box of the open dialog that takes the next pick, by its name, or null for none. */
export async function readActiveSelection(page) {
  const dialog = openDialog(page);
  if (!(await dialog.count())) return null;
  return dialog.evaluate(element => {
    const boxes = [...element.querySelectorAll('.cad-feature-selection')];
    // A box marked active first; one with its own pick button pressed, as Extrude's Select profile, otherwise.
    const active =
      boxes.find(box => box.hasAttribute('data-active') && box.getAttribute('data-active') !== 'false') ??
      boxes.find(box => box.querySelector('button[aria-pressed="true"]'));
    if (!active) return null;
    return active.getAttribute('aria-label') ?? active.querySelector('small')?.textContent?.trim() ?? null;
  });
}

/**
 * The Feature list row the rollback bar sits below, by name: the last row when it's at the end. Null with no list or
 * no rows.
 */
export async function readRollback(page) {
  const list = page.getByRole('region', { name: 'Features', exact: true });
  if (!(await list.count())) return null;
  return list.evaluate(region => {
    const nameOf = item => {
      const button = item?.querySelector(':scope > button');
      return (
        [...(button?.querySelectorAll(':scope > span:not([aria-hidden])') ?? [])]
          .find(span => !span.getAttribute('role'))
          ?.textContent?.trim() ?? null
      );
    };
    const bar = region.querySelector('.cad-rollback-bar');
    const rows = [...(region.querySelector('ol')?.children ?? [])].filter(
      item => item.tagName === 'LI' && !item.classList.contains('cad-feature-end-drop')
    );
    const row = bar?.closest('li') ?? rows.at(-1);
    return row ? nameOf(row) : null;
  });
}

/**
 * What's selected: the Feature list rows and Parts list rows shown selected, by name, and the plane or face picked in
 * the 3D view, as its status line names it.
 */
export async function readSelection(page) {
  return page.evaluate(() => {
    const nameOf = button =>
      [...button.querySelectorAll(':scope > span:not([aria-hidden])')].find(span => !span.getAttribute('role'))?.textContent?.trim() ??
      null;
    const region = document.querySelector('section[aria-label="Features"], [role=region][aria-label="Features"]');
    const features = region
      ? [...region.querySelectorAll('li > button[aria-current="true"], li > button[aria-pressed="true"]')].map(nameOf).filter(Boolean)
      : [];
    const parts = [...document.querySelectorAll('[aria-label="Parts"] li > button[aria-pressed="true"]:not(.cad-part-eye)')]
      .map(button => button.querySelector('span:not([aria-hidden]):not([role])')?.textContent?.trim())
      .filter(Boolean);
    const view = document.querySelector('[data-testid="workspace-3d"]')?.getAttribute('data-picked') ?? null;
    return { features: [...new Set(features)], parts, view };
  });
}

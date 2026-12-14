import { createAdapter as sketchAdapter } from './sketch.mjs';
import path from 'node:path';
import process from 'node:process';
import { settledSnapshot } from '../settle.mjs';
import { readActiveSelection, readDialogFields, readFeatures, readParts, readRollback, readSelection } from './studioLists.mjs';
import { exportStep, extrudeRegions, parseSketchPick, saveDesign, studioCamera, studioPlanes, viewPick } from './studioPick.mjs';
import { checkStudio, studioContent, studioState } from './studioModel.mjs';

const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Part Studio steps use visible feature names and labelled controls; source reads never perform edits. Files a step
 * writes (`exportstep`, `savedesign`) are relative to `baseDir`: the scenario file's folder, or where a session started.
 */
export async function createAdapter(page, url, { baseDir = process.env.INIT_CWD ?? process.cwd(), skipNewDesign = false } = {}) {
  const base = await sketchAdapter(page, url, { skipNewDesign }),
    checkpoints = new Map();
  const readDocument = () =>
    page.evaluate(async () => {
      const activeDraft = job => {
        const d = job?.design;
        return (d?.studios?.find(s => s.id === d.activeStudioId) ?? d?.studios?.[0])?.draft ?? null;
      };
      const jobId = location.pathname.split('/')[2];
      if (window.__camncSpecHooks?.getJob) return activeDraft(await window.__camncSpecHooks.getJob(jobId));
      const moduleUrl = performance
        .getEntriesByType('resource')
        .map(entry => entry.name)
        .filter(name => name.includes('/src/cam/jobDb.ts'))
        .at(-1);
      if (!moduleUrl) throw new Error('Studio specs require the dev server or a VITE_SPEC_HOOKS=1 preview build');
      const { getJob } = await import(moduleUrl);
      return activeDraft(await getJob(jobId));
    });
  const read = async () => {
    // A modal dialog playing its closing animation still hides the page from accessibility queries: let it finish.
    await page
      .locator('[role="dialog"][data-state="closed"]')
      .first()
      .waitFor({ state: 'detached', timeout: 2000 })
      .catch(() => {});
    const document = await readDocument();
    const dialog = page.getByRole('dialog');
    const parts = page.getByRole('list', { name: 'Parts', exact: true });
    const listedParts = await parts.getByRole('listitem').evaluateAll(rows =>
      rows.map(row => ({
        name: row.querySelector('button > span:not([aria-hidden])')?.textContent,
        thickness: Number(row.querySelector('button small')?.textContent.replace(/mm$/, '').trim()),
      }))
    );
    const partIssues = await parts.getByRole('img').evaluateAll(items => items.map(item => item.getAttribute('aria-label')));
    const workspaceHeading = page.getByText('PART STUDIO', { exact: true });
    const workspaceLabel = (await workspaceHeading.count()) === 1 ? await workspaceHeading.locator('..').innerText() : '';
    const workspacePartCount = !workspaceLabel
      ? null
      : /\bone part\b/.test(workspaceLabel)
        ? 1
        : Number(/\b(\d+) parts\b/.exec(workspaceLabel)?.[1]);
    const dialogSelections = {};
    // A Boolean's boxes, and a Joint's under each style's names.
    for (const name of ['Tools', 'Targets', 'Tenon parts', 'Mortise parts', 'Parts', 'Crossing parts', 'Mating parts']) {
      const group = dialog.getByRole('group', { name, exact: true });
      if (await group.count())
        dialogSelections[name] = await group.getByRole('listitem').evaluateAll(items =>
          items.map(item =>
            [...item.childNodes]
              .filter(node => node.nodeName !== 'BUTTON')
              .map(node => node.textContent)
              .join('')
              .trim()
          )
        );
    }
    const measurements = await page.locator('.cad-studio-measure-results button').evaluateAll(buttons =>
      Object.fromEntries(
        buttons.map(button => {
          const text = button.getAttribute('aria-label') ?? button.innerText,
            at = text.indexOf(': ');
          return [text.slice(0, at), text.slice(at + 2)];
        })
      )
    );
    const dialogName = (await dialog.count())
      ? await dialog.evaluate(
          element =>
            element.getAttribute('aria-label') ?? document.getElementById(element.getAttribute('aria-labelledby'))?.textContent ?? null
        )
      : null;
    const sectionDialog = page.getByRole('dialog', { name: 'Section view', exact: true });
    const editingSection = (await sectionDialog.count()) > 0;
    const section = {
      active: (await page.getByRole('button', { name: 'Edit section view', exact: true }).count()) > 0,
      editing: editingSection,
      ...(editingSection
        ? {
            plane: await sectionDialog.getByRole('combobox', { name: 'Section plane', exact: true }).inputValue(),
            offset: await sectionDialog.getByRole('textbox', { name: 'Offset', exact: true }).inputValue(),
            flipped: (await sectionDialog.getByRole('button', { name: 'Flip plane', exact: true }).getAttribute('aria-pressed')) === 'true',
          }
        : {}),
    };
    return {
      ...studioState(document),
      content: studioContent(document),
      listedParts,
      partIssues,
      workspacePartCount,
      dialogSelections,
      measurements,
      section,
      dialog: dialogName,
      extrudeRegions: await extrudeRegions(page),
      planes: await studioPlanes(page),
      camera: await studioCamera(page),
      features: await readFeatures(page),
      parts: await readParts(page),
      dialogFields: await readDialogFields(page),
      activeSelection: await readActiveSelection(page),
      rollback: await readRollback(page),
      selection: await readSelection(page),
    };
  };
  const step = async text => {
    const [verb] = text.split(' '),
      rest = text.slice(verb.length).trim();
    if (
      ![
        'feature',
        'dialogfill',
        'dialogconfirm',
        'dialogcancel',
        'checkpoint',
        'studiotool',
        'selectpart',
        'dialogselect',
        'dialogcheck',
        'featureaction',
        'dialogfocus',
        'dialogremove',
        'pickviewcenter',
        'viewpick',
        'selectfeature',
        'featureeye',
        'dialogtab',
        'featuremenu',
        'partmenu',
        'menuitem',
        'exportstep',
        'savedesign',
        'featurefilter',
        'panelclose',
        'viewmenu',
        'searchtool',
        'dialogoption',
        'dragfeature',
        'rdrag',
      ].includes(verb)
    )
      return base.step(text);
    if (!(await base.inDemo())) throw new Error('Studio workflow input requires demo mode');
    const since = await settledSnapshot(page);
    if (verb === 'viewpick') {
      // With a sketch open the pick is on its drawing, as a person picks an edge or places a dimension there.
      // An open sketch, not the Sketch dialog still waiting for its plane, which has the same name.
      if (await page.locator('[role=dialog].cad-sketch-dialog').isVisible()) await base.step(`click ${parseSketchPick(rest).join(',')}`);
      else await viewPick(page, rest);
    } else if (verb === 'featureeye') {
      // A row's eye only shows while the row is hovered, so hover it first, as a person does, then click the eye.
      // The origin's row has no button of its own, so default geometry is found by its row's name.
      const features = page.getByRole('region', { name: 'Features', exact: true });
      const geometry = features
        .getByRole('list', { name: 'Default geometry', exact: true })
        .getByRole('listitem')
        .filter({ has: page.getByText(rest, { exact: true }) });
      const row = (await geometry.count())
        ? geometry
        : features.getByRole('button', { name: new RegExp(`^${escapePattern(rest)}(?:\\s|$)`) }).locator('xpath=ancestor::li[1]');
      if ((await row.count()) !== 1) throw new Error(`Feature name must identify one row: ${rest}`);
      await row.hover();
      await row.getByRole('button', { name: /^(Show|Hide)$/ }).click();
    } else if (verb === 'dialogtab') {
      await page.getByRole('dialog').getByRole('tab', { name: rest, exact: true }).click();
    } else if (verb === 'featuremenu') {
      // Only the right-click: a separate `menuitem` step chooses from the menu, as a person's second click does.
      const features = page.getByRole('region', { name: 'Features', exact: true });
      const plane = features.getByRole('list', { name: 'Default geometry', exact: true }).getByRole('button', { name: rest, exact: true });
      const row = (await plane.count()) ? plane : features.getByRole('button', { name: new RegExp(`^${escapePattern(rest)}(?:\\s|$)`) });
      if ((await row.count()) !== 1) throw new Error(`Feature name must identify one row: ${rest}`);
      await row.click({ button: 'right' });
      await page.getByRole('menu').first().waitFor();
    } else if (verb === 'featurefilter') {
      // Into the box above the Feature list, as a person clicks it, selects what's there and types; nothing clears it.
      const box = page.getByRole('searchbox', { name: 'Filter by name or type', exact: true });
      await box.click();
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+A`);
      if (rest) await page.keyboard.type(rest);
      else await page.keyboard.press('Backspace');
    } else if (verb === 'dialogoption') {
      // An entry of a dialog's open list, such as a material, by the start of its name.
      await page
        .getByRole('dialog')
        .getByRole('option', { name: new RegExp(`^${escapePattern(rest)}(?:\\s|$)`) })
        .first()
        .click();
    } else if (verb === 'searchtool') {
      // A command found by name, as a person opens Search tools (Alt+C), types it and takes the first result with Enter.
      await page.keyboard.press('Alt+c');
      await page.keyboard.type(rest);
      await page.keyboard.press('Enter');
    } else if (verb === 'viewmenu') {
      // The menu under the view cube, then one of its items, as a person opens it and picks: `viewmenu` alone only opens it.
      await page.getByRole('button', { name: 'View menu', exact: true }).click();
      if (rest) {
        const menu = page.getByRole('menu', { name: 'View menu', exact: true });
        await menu
          .getByRole('menuitem', { name: rest, exact: true })
          .or(menu.getByRole('menuitemcheckbox', { name: rest, exact: true }))
          .click();
      }
    } else if (verb === 'panelclose') {
      // The close cross of a named panel, such as Dependencies of Extrude 1.
      await page.getByRole('dialog', { name: rest, exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
    } else if (verb === 'menuitem') {
      // A switch in a menu, such as Perspective view, is a checkbox item.
      const menu = page.getByRole('menu');
      const item = menu
        .getByRole('menuitem', { name: rest, exact: true })
        .or(menu.getByRole('menuitemcheckbox', { name: rest, exact: true }));
      if ((await item.count()) !== 1) throw new Error(`The open menu must have one item named ${rest}`);
      await item.click();
    } else if (verb === 'selectfeature') {
      // One click on a named row of the feature list, a default plane included, as a person selects it there.
      const features = page.getByRole('region', { name: 'Features', exact: true });
      const plane = features.getByRole('list', { name: 'Default geometry', exact: true }).getByRole('button', { name: rest, exact: true });
      const row = (await plane.count()) ? plane : features.getByRole('button', { name: new RegExp(`^${escapePattern(rest)}(?:\\s|$)`) });
      if ((await row.count()) !== 1) throw new Error(`Feature name must identify one row: ${rest}`);
      await row.click();
    } else if (verb === 'exportstep' || verb === 'savedesign') {
      if (!rest) throw new Error(`${verb} takes a file path`);
      const file = path.resolve(baseDir, rest);
      await (verb === 'exportstep' ? exportStep(page, file) : saveDesign(page, file));
    } else if (verb === 'pickviewcenter') {
      // A single stock board is centered by the named camera view. This is a real canvas click, never a model edit.
      const canvas = page.getByTestId('workspace-3d').locator('canvas').first();
      await canvas.waitFor();
      const box = await canvas.boundingBox();
      if (!box) throw new Error('The workspace canvas has no visible bounds');
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    } else if (verb === 'studiotool') {
      // A command that doesn't fit the toolbar's width is in its More menu.
      const features = page
        .getByRole('toolbar', { name: 'Part Studio toolbar', exact: true })
        .getByRole('group', { name: 'Part Studio features', exact: true });
      const button = features.getByRole('button', { name: rest, exact: true });
      if (await button.count()) await button.click();
      else {
        await features.getByRole('button', { name: 'More', exact: true }).click();
        await page.getByRole('menu').getByRole('menuitem', { name: rest, exact: true }).click();
      }
    } else if (verb === 'partmenu') {
      // A Parts list row's context menu, as `featuremenu` opens a Feature list row's; `menuitem` then picks from it.
      const rows = page
        .getByRole('list', { name: 'Parts', exact: true })
        .getByRole('listitem')
        .filter({ has: page.getByText(rest, { exact: true }) });
      if ((await rows.count()) !== 1) throw new Error(`Part name must identify one rendered row: ${rest}`);
      await rows.getByRole('button').first().click({ button: 'right' });
      await page.getByRole('menu').waitFor();
    } else if (verb === 'selectpart') {
      const rows = page
        .getByRole('list', { name: 'Parts', exact: true })
        .getByRole('listitem')
        .filter({ has: page.getByText(rest, { exact: true }) });
      if ((await rows.count()) !== 1) throw new Error(`Part name must identify one rendered row: ${rest}`);
      await rows.getByRole('button').first().click();
    } else if (verb === 'dialogfocus') {
      // A selection box is a group, or a button where the whole box starts its pick.
      const dialog = page.getByRole('dialog');
      await dialog
        .getByRole('group', { name: rest, exact: true })
        .or(dialog.getByRole('button', { name: rest, exact: true }))
        .click();
    } else if (verb === 'dialogremove') {
      const at = rest.indexOf(' = ');
      if (at < 0) throw new Error('dialogremove takes Box = Part name');
      const name = rest.slice(0, at),
        part = rest.slice(at + 3);
      await page
        .getByRole('dialog')
        .getByRole('group', { name, exact: true })
        .getByRole('button', { name: `Take ${part} out of ${name.toLowerCase()}`, exact: true })
        .click();
    } else if (verb === 'dialogselect' || verb === 'dialogcheck') {
      const at = rest.indexOf(' = ');
      if (at < 0) throw new Error(`${verb} takes Label = value`);
      const label = rest.slice(0, at);
      const field =
        verb === 'dialogselect'
          ? page.getByRole('dialog').getByRole('combobox', { name: label, exact: true })
          : page.getByRole('dialog').getByLabel(label, { exact: true });
      if (verb === 'dialogselect') await field.selectOption(rest.slice(at + 3));
      else {
        const value = rest.slice(at + 3);
        if (!['true', 'false'].includes(value)) throw new Error('dialogcheck requires true or false');
        // A toggle button, as Flip direction, is pressed or not rather than checked.
        const pressed = await field.getAttribute('aria-pressed');
        if (pressed === null) await field.setChecked(value === 'true');
        else if ((pressed === 'true') !== (value === 'true')) await field.click();
      }
    } else if (verb === 'rdrag') {
      // A real right-button drag on the 3D view, as a person turns it: pressed at x,y px from the canvas's top left
      // (pick empty canvas, away from the parts and the view cube), moved by dx,dy px in 40 small steps over about
      // 0.65 s, then released.
      const match = rest.match(/^(-?[\d.]+),(-?[\d.]+) (-?[\d.]+),(-?[\d.]+)$/);
      if (!match) throw new Error('rdrag takes x,y dx,dy in pixels');
      const [x, y, dx, dy] = match.slice(1).map(Number);
      const canvas = page.getByTestId('workspace-3d').locator('canvas').first();
      await canvas.waitFor();
      const box = await canvas.boundingBox();
      if (!box) throw new Error('The workspace canvas has no visible bounds');
      const from = { x: box.x + x, y: box.y + y };
      await page.mouse.move(from.x, from.y);
      await page.mouse.down({ button: 'right' });
      for (let i = 1; i <= 40; i++) {
        await page.mouse.move(from.x + (dx * i) / 40, from.y + (dy * i) / 40);
        await page.waitForTimeout(16);
      }
      await page.mouse.up({ button: 'right' });
    } else if (verb === 'dragfeature') {
      // A row dragged onto another, landing just before it, or onto the free space under the last row with "end".
      const at = rest.indexOf(' > ');
      if (at < 0) throw new Error('dragfeature takes Feature name > Feature name or end');
      const features = page.getByRole('region', { name: 'Features', exact: true });
      const rowOf = name => features.getByRole('button', { name: new RegExp(`^${escapePattern(name)}(?:\\s|$)`) });
      const from = rowOf(rest.slice(0, at)),
        ontoName = rest.slice(at + 3);
      const onto = ontoName === 'end' ? features.getByRole('listitem', { name: 'End of feature list', exact: true }) : rowOf(ontoName);
      if ((await from.count()) !== 1 || (await onto.count()) !== 1) throw new Error(`dragfeature rows must each identify one row: ${rest}`);
      await from.dragTo(onto);
    } else if (verb === 'featureaction') {
      const at = rest.indexOf(' = ');
      if (at < 0) throw new Error('featureaction takes Feature name = Action');
      const name = rest.slice(0, at),
        action = rest.slice(at + 3);
      const row = page
        .getByRole('region', { name: 'Features', exact: true })
        .getByRole('button', { name: new RegExp(`^${escapePattern(name)}(?:\\s|$)`) });
      if ((await row.count()) !== 1) throw new Error(`Feature name must identify one row: ${name}`);
      await row.click({ button: 'right' });
      await page.getByRole('menuitem', { name: action, exact: true }).click();
    } else if (verb === 'feature') {
      const feature = page
        .getByRole('region', { name: 'Features', exact: true })
        .getByRole('button', { name: new RegExp(`^${escapePattern(rest)}(?:\\s|$)`) });
      // An ambiguous feature name must fail rather than silently editing the wrong part.
      if ((await feature.count()) !== 1) throw new Error(`Feature name must identify one row: ${rest}`);
      await feature.dblclick();
      await page.getByRole('dialog').waitFor();
    } else if (verb === 'dialogfill') {
      const at = rest.indexOf(' = ');
      if (at < 0) throw new Error('dialogfill takes Label = value');
      const label = rest.slice(0, at);
      const field = page.getByRole('dialog').getByRole('textbox', { name: new RegExp(`^${escapePattern(label)}(?:\\s+(?:mm|deg|°))?$`) });
      if ((await field.count()) !== 1) throw new Error(`Dialog field must identify one visible textbox: ${label}`);
      await field.fill(rest.slice(at + 3));
    } else if (verb === 'dialogconfirm' || verb === 'dialogcancel') {
      const dialog = page.getByRole('dialog');
      await dialog
        .getByRole('button', { name: verb === 'dialogconfirm' ? /^(OK|Save|Cut|Confirm [a-z ]+)$/ : 'Cancel', exact: true })
        .click();
      await dialog.waitFor({ state: 'hidden' });
    } else {
      if (!rest || checkpoints.has(rest)) throw new Error(`Checkpoint must have a unique name: ${rest}`);
      checkpoints.set(rest, await read());
    }
    await base.settle(since);
  };
  return {
    ...base,
    step,
    state: async () => ({ ...(await base.state()), studio: await read() }),
    check: async expected => {
      const { studio, ...sketch } = expected;
      return [...(await base.check(sketch)), ...(studio ? checkStudio(studio, await read(), checkpoints) : [])];
    },
  };
}

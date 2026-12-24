import '@/style.css';
import { createBlankPartStudio, type PartStudioV1 } from '@/cam/jobDb';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent, page } from '@vitest/browser/context';
import { createPlateDocument } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PartStudioTabs } from './PartStudioTabs';

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
});

function makeStudios(): PartStudioV1[] {
  const first = createBlankPartStudio('Christmas Tree');
  const second = createBlankPartStudio('Snowflake Star');
  second.draft = {
    ...createPlateDocument({ name: 'Snowflake Star', width: 100, height: 60, thickness: 12 }),
    id: second.id,
  };
  return [first, second];
}

function defaultProps(studios: PartStudioV1[], activeStudioId = studios[0]!.id) {
  return {
    studios,
    activeStudioId,
    onSelect: vi.fn(),
    onAdd: vi.fn(),
    onImportFile: vi.fn(),
    onRename: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
  };
}

function resolveCssColor(cssVar: string): string {
  const probe = document.createElement('span');
  probe.style.color = `var(${cssVar})`;
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

describe('PartStudioTabs', () => {
  it('renders M3 Secondary Tabs with a 2px bottom indicator on the active tab and no boxed border', () => {
    const studios = makeStudios();
    render(<PartStudioTabs {...defaultProps(studios)} />);

    const firstTab = screen.getByRole('tab', { name: 'Christmas Tree' });
    const secondTab = screen.getByRole('tab', { name: /Snowflake Star/ });

    expect(firstTab.getAttribute('aria-selected')).toBe('true');
    expect(secondTab.getAttribute('aria-selected')).toBe('false');

    const indicator = firstTab.querySelector('[data-slot="tab-indicator"]');
    expect(indicator).toBeTruthy();
    expect(getComputedStyle(indicator!).height).toBe('2px');
    expect(getComputedStyle(indicator!).backgroundColor).toBe(resolveCssColor('--md-sys-color-primary'));
    expect(secondTab.querySelector('[data-slot="tab-indicator"]')).toBeNull();

    // No boxed border on tabs
    expect(getComputedStyle(firstTab).borderTopWidth).toBe('0px');
    expect(getComputedStyle(firstTab).borderRightWidth).toBe('0px');
    expect(getComputedStyle(firstTab).borderLeftWidth).toBe('0px');
    expect(getComputedStyle(secondTab).borderTopWidth).toBe('0px');

    // Icon-only actions trigger stays centered rather than inheriting has-[>svg]:px-3
    const actionsBtn = screen.getByRole('button', { name: 'Actions for Christmas Tree' });
    const actionsStyle = getComputedStyle(actionsBtn);
    expect(actionsStyle.paddingLeft).toBe(actionsStyle.paddingRight);
  });

  it('follows the page theme using M3 tokens in light and dark modes (including rename input)', async () => {
    const studios = makeStudios();
    const props = defaultProps(studios);
    const { container } = render(<PartStudioTabs {...props} />);

    const bar = container.querySelector('[data-slot="part-studio-tabs-bar"]') as HTMLElement;
    const activeTab = screen.getByRole('tab', { name: 'Christmas Tree' });
    expect(getComputedStyle(bar).backgroundColor).toBe(resolveCssColor('--md-sys-color-surface-container-low'));
    expect(getComputedStyle(activeTab).color).toBe(resolveCssColor('--md-sys-color-primary'));

    document.documentElement.classList.add('dark');
    const darkPrimary = resolveCssColor('--md-sys-color-primary');
    expect(getComputedStyle(bar).backgroundColor).toBe(resolveCssColor('--md-sys-color-surface-container-low'));
    await waitFor(() => expect(getComputedStyle(activeTab).color).toBe(darkPrimary));

    // Dark-mode inline rename input picks up surface-container-highest
    fireEvent.doubleClick(activeTab);
    const input = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    expect(getComputedStyle(input).backgroundColor).toBe(resolveCssColor('--md-sys-color-surface-container-highest'));
  });

  it('shows the dirty dot only on studios with visible changes', () => {
    const studios = makeStudios();
    render(<PartStudioTabs {...defaultProps(studios)} />);

    const firstTab = screen.getByRole('tab', { name: 'Christmas Tree' });
    const secondTab = screen.getByRole('tab', { name: /Snowflake Star/ });

    expect(firstTab.querySelector('[data-slot="tab-dirty-dot"]')).toBeNull();
    expect(secondTab.querySelector('[data-slot="tab-dirty-dot"]')).toBeTruthy();
  });

  it('supports clicking tabs, wrap-around arrow navigation, and no-op when clicking active tab', () => {
    const studios = makeStudios();
    const props = defaultProps(studios);
    render(<PartStudioTabs {...props} />);

    const firstTab = screen.getByRole('tab', { name: 'Christmas Tree' });
    const secondTab = screen.getByRole('tab', { name: /Snowflake Star/ });

    fireEvent.click(firstTab);
    expect(props.onSelect).not.toHaveBeenCalled();

    fireEvent.click(secondTab);
    expect(props.onSelect).toHaveBeenCalledWith(studios[1]!.id);

    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(secondTab);
    expect(props.onSelect).toHaveBeenLastCalledWith(studios[1]!.id);

    fireEvent.keyDown(secondTab, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(firstTab);
    expect(props.onSelect).toHaveBeenLastCalledWith(studios[0]!.id);
  });

  it('supports F2/double-click inline rename, blur commit, no-op on blank/unchanged, and restores focus on Enter/Escape', async () => {
    const studios = makeStudios();
    const props = defaultProps(studios);
    render(<PartStudioTabs {...props} />);

    const firstTab = screen.getByRole('tab', { name: 'Christmas Tree' });
    firstTab.focus();
    await userEvent.keyboard('{F2}');

    let input = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    await userEvent.fill(input, 'Pine Tree');
    await userEvent.keyboard('{Enter}');
    expect(props.onRename).toHaveBeenCalledWith(studios[0]!.id, 'Pine Tree');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Christmas Tree' }));

    // Escape cancels without renaming and restores focus to the tab
    screen.getByRole('tab', { name: 'Christmas Tree' }).focus();
    await userEvent.keyboard('{F2}');
    input = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    await userEvent.fill(input, 'Ignored Name');
    await userEvent.keyboard('{Escape}');
    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Christmas Tree' }));

    // Double-click + whitespace/unchanged does not call onRename; valid blur commits
    fireEvent.doubleClick(screen.getByRole('tab', { name: 'Christmas Tree' }));
    input = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(props.onRename).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(screen.getByRole('tab', { name: 'Christmas Tree' }));
    input = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    fireEvent.change(input, { target: { value: 'Oak Tree' } });
    fireEvent.blur(input);
    expect(props.onRename).toHaveBeenLastCalledWith(studios[0]!.id, 'Oak Tree');
  });

  it('triggers Rename, Duplicate, Delete (with confirmation for accepted studios), Add, and Import', async () => {
    const studios = makeStudios();
    studios[0] = { ...studios[0]!, accepted: studios[0]!.draft, acceptedRevision: 1 };
    const props = defaultProps(studios);
    const { container } = render(<PartStudioTabs {...props} />);

    await userEvent.click(screen.getByRole('button', { name: 'Actions for Christmas Tree' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));
    expect(props.onDuplicate).toHaveBeenCalledWith(studios[0]!.id);

    // Accepted studio prompts AlertDialog before deleting
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Christmas Tree' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    expect(props.onDelete).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(props.onDelete).not.toHaveBeenCalled();

    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Christmas Tree' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Part Studio' }));
    expect(props.onDelete).toHaveBeenCalledWith(studios[0]!.id);

    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Christmas Tree' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const renameInput = await screen.findByRole('textbox', { name: 'Rename Christmas Tree' });
    await userEvent.fill(renameInput, 'Menu Renamed');
    await userEvent.keyboard('{Enter}');
    expect(props.onRename).toHaveBeenCalledWith(studios[0]!.id, 'Menu Renamed');

    await userEvent.click(await screen.findByRole('button', { name: 'New Part Studio' }));
    expect(props.onAdd).toHaveBeenCalledTimes(1);

    const fileInput = container.querySelector('input[type="file"][aria-label="Import Part Studio file"]') as HTMLInputElement;
    const file = new File(['{}'], 'part.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(props.onImportFile).toHaveBeenCalledWith(file);
    expect(fileInput.value).toBe('');
  });

  it('disables Delete when only one studio exists and blocks interactions when disabled={true}', async () => {
    const studios = makeStudios();
    const singleProps = defaultProps([studios[0]!]);
    const { rerender } = render(<PartStudioTabs {...singleProps} />);

    await userEvent.click(screen.getByRole('button', { name: 'Actions for Christmas Tree' }));
    const deleteItem = await screen.findByRole('menuitem', { name: 'Delete' });
    expect(deleteItem.getAttribute('aria-disabled')).toBe('true');

    // Close menu, then render disabled={true} with two studios
    await userEvent.keyboard('{Escape}');
    await screen.findByRole('tab', { name: 'Christmas Tree' });
    const disabledProps = defaultProps(studios);
    rerender(<PartStudioTabs {...disabledProps} disabled />);

    const secondTab = await screen.findByRole('tab', { name: /Snowflake Star/ });
    fireEvent.click(secondTab);
    fireEvent.doubleClick(secondTab);
    fireEvent.keyDown(secondTab, { key: 'F2' });
    expect(disabledProps.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect((screen.getByRole('button', { name: 'New Part Studio' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Import .json as tab' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps tabs legible and horizontally scrollable with overflow cue on narrow viewports (390×844 & 840×768)', async () => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    const studios = ['Christmas Tree', 'Snowflake Star', 'Shelf Bracket', 'Tray Divider', 'Cable Clip'].map(name =>
      createBlankPartStudio(name)
    );
    try {
      await page.viewport(390, 844);
      render(<PartStudioTabs {...defaultProps(studios, studios[0]!.id)} />);
      const tablist = screen.getByRole('tablist', { name: 'Part Studios' });
      await waitFor(() => {
        expect(tablist.getBoundingClientRect().width).toBeGreaterThan(180);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
        expect(screen.getByRole('button', { name: 'Scroll tabs right' })).toBeTruthy();
      });
      const firstTab = screen.getByRole('tab', { name: 'Christmas Tree' });
      expect(firstTab.getBoundingClientRect().width).toBeGreaterThan(80);
      await userEvent.click(screen.getByRole('button', { name: 'Scroll tabs right' }));
      await waitFor(() => expect(tablist.scrollLeft).toBeGreaterThan(0));

      await page.viewport(840, 768);
      await waitFor(() => {
        expect(tablist.getBoundingClientRect().width).toBeGreaterThan(500);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(840);
      });
    } finally {
      await page.viewport(original.width, original.height);
    }
  });
});

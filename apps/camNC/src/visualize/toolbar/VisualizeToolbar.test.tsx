import '@/style.css';
import { useStore } from '@/store/store';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { page } from '@vitest/browser/context';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { NumberInput } from '@wbcnc/ui/components/number-input';
import { Slider } from '@wbcnc/ui/components/slider';
import { Switch } from '@wbcnc/ui/components/switch';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';
import { Joystick } from 'lucide-react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipIconButton } from './TooltipIconButton';
import { ViewSwitcher } from './ViewSwitcher';
import { VisualizeToolbar } from './VisualizeToolbar';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useNavigate: () => vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  useStore.setState({ stockHeight: 0, toolDiameter: 6, toolpath: null, machinePanelOpen: false });
});

describe('@wbcnc/ui Slider', () => {
  it('renders label, formatted value, and fires onChange / onChangeEnd on keyboard step', () => {
    const onChange = vi.fn();
    const onChangeEnd = vi.fn();
    render(
      <Slider
        label="Z scale"
        size="sm"
        minValue={1}
        maxValue={20}
        step={0.5}
        value={5}
        getValue={v => `${v}×`}
        onChange={onChange}
        onChangeEnd={onChangeEnd}
      />
    );

    const slider = screen.getByRole('slider', { name: 'Z scale' });
    expect(slider.getAttribute('aria-valuemin')).toBe('1');
    expect(slider.getAttribute('aria-valuemax')).toBe('20');
    expect(slider.getAttribute('aria-valuenow')).toBe('5');
    expect(screen.getByText('5×')).toBeTruthy();

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith(5.5);
    expect(onChangeEnd).toHaveBeenCalledWith(5.5);
  });

  it('respects isDisabled', () => {
    const onChange = vi.fn();
    render(<Slider label="Feed override" minValue={10} maxValue={200} value={100} isDisabled onChange={onChange} />);
    const slider = screen.getByRole('slider', { name: 'Feed override' });
    expect(slider.getAttribute('data-disabled')).toBe('');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('@wbcnc/ui Switch', () => {
  it('toggles checked state when clicked via its label', () => {
    function Harness() {
      const [checked, setChecked] = useState(false);
      return (
        <Switch size="sm" checked={checked} onCheckedChange={setChecked}>
          <span>Material removal</span>
        </Switch>
      );
    }

    render(<Harness />);
    const toggle = screen.getByRole('switch', { name: 'Material removal' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByText('Material removal'));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});

describe('@wbcnc/ui NumberInput', () => {
  it('formats decimals and unit, clamps on blur, and steps cleanly with arrow keys', () => {
    const onValueChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState<number | undefined>(3.2);
      return (
        <NumberInput
          label="Stock Height"
          min={0}
          max={50}
          step={0.1}
          value={val}
          formatOptions={{ style: 'unit', unit: 'millimeter', minimumFractionDigits: 2, maximumFractionDigits: 2 }}
          onValueChange={next => {
            setVal(next);
            onValueChange(next);
          }}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Stock Height' });
    expect(input.value).toBe('3.20');
    expect(screen.getByText('mm')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(onValueChange).toHaveBeenLastCalledWith(3.3);
    expect(input.value).toBe('3.30');

    // Out-of-range typing clamps on blur
    fireEvent.change(input, { target: { value: '120.456' } });
    fireEvent.blur(input);
    expect(onValueChange).toHaveBeenLastCalledWith(50);
    expect(input.value).toBe('50.00');

    // Comma decimal and negative clamping
    fireEvent.change(input, { target: { value: '-2,5' } });
    fireEvent.blur(input);
    expect(onValueChange).toHaveBeenLastCalledWith(0);
    expect(input.value).toBe('0.00');

    // Invalid input reverts on blur
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(input.value).toBe('0.00');
  });
});

describe('Visualize toolbar HeroUI replacements', () => {
  it('composes TooltipIconButton inside Radix DropdownMenuTrigger asChild', async () => {
    render(
      <TooltipProvider>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <TooltipIconButton label="Machine/FluidNC" icon={<Joystick />} onClick={() => {}} />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Connection settings</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
    );

    const trigger = screen.getByRole('button', { name: 'Machine/FluidNC' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect(await screen.findByText('Connection settings')).toBeTruthy();
  });

  it('disables 3D view buttons in ViewSwitcher without a toolpath and switches when available', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <TooltipProvider>
        <ViewSwitcher view="top" hasToolpath={false} onSelect={onSelect} />
      </TooltipProvider>
    );

    const depth3d = screen.getByRole<HTMLButtonElement>('button', { name: '3D View' });
    expect(depth3d.disabled).toBe(true);
    fireEvent.click(depth3d);
    expect(onSelect).not.toHaveBeenCalled();

    rerender(
      <TooltipProvider>
        <ViewSwitcher view="top" hasToolpath={true} onSelect={onSelect} />
      </TooltipProvider>
    );
    expect(depth3d.disabled).toBe(false);
    fireEvent.click(depth3d);
    expect(onSelect).toHaveBeenCalledWith('3d');
  });

  it('updates stock height through VisualizeToolbar NumberInput dialog', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <VisualizeToolbar />
        </TooltipProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Stock Height' }));
    const input = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Stock Height' });
    expect(input.value).toBe('0.00');
    fireEvent.change(input, { target: { value: '12.5' } });
    fireEvent.blur(input);
    expect(useStore.getState().stockHeight).toBe(12.5);
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  });

  it('keeps Tool Diameter and Stock Height values visible at laptop widths (1280px) with machinePanelOpen, and hides them below 1120px', async () => {
    useStore.setState({ toolDiameter: 6, stockHeight: 18, machinePanelOpen: true });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <VisualizeToolbar />
        </TooltipProvider>
      </QueryClientProvider>
    );

    const toolValue = screen.getByText('6mm');
    const stockValue = screen.getByText('18mm');
    expect(toolValue.className).toContain('max-[1120px]:hidden');
    expect(toolValue.className).not.toContain('max-[1680px]:hidden');
    expect(stockValue.className).toContain('max-[1120px]:hidden');
    expect(stockValue.className).not.toContain('max-[1680px]:hidden');

    try {
      await page.viewport(1280, 800);
      expect(getComputedStyle(toolValue).display).not.toBe('none');
      expect(getComputedStyle(stockValue).display).not.toBe('none');

      await page.viewport(1024, 800);
      expect(getComputedStyle(toolValue).display).toBe('none');
      expect(getComputedStyle(stockValue).display).toBe('none');
    } finally {
      await page.viewport(1280, 800);
    }
  });
});

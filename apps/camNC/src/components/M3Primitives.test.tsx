import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Form, FormControl, FormDescription, FormField, FormItem, FormMessage } from '@wbcnc/ui/components/form';
import { NumberInput } from '@wbcnc/ui/components/number-input';
import { Slider } from '@wbcnc/ui/components/slider';
import { Switch } from '@wbcnc/ui/components/switch';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(cleanup);

describe('Switch', () => {
  it('toggles via both the switch button and its label', () => {
    function Controlled() {
      const [checked, setChecked] = useState(false);
      return (
        <Switch size="sm" checked={checked} onCheckedChange={setChecked}>
          Stock video
        </Switch>
      );
    }

    render(<Controlled />);
    const control = screen.getByRole('switch', { name: 'Stock video' });
    expect(control.getAttribute('aria-checked')).toBe('false');
    expect(control.getAttribute('data-state')).toBe('unchecked');

    fireEvent.click(control);
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.getAttribute('data-state')).toBe('checked');

    fireEvent.click(screen.getByText('Stock video'));
    expect(control.getAttribute('aria-checked')).toBe('false');
  });

  it('does not toggle when disabled', () => {
    const onChange = vi.fn();
    render(
      <Switch checked={false} disabled onCheckedChange={onChange}>
        Rapids
      </Switch>
    );
    const control = screen.getByRole('switch', { name: 'Rapids' });
    fireEvent.click(control);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders cleanly without children when given an aria-label', () => {
    const onChange = vi.fn();
    const { container } = render(<Switch checked={false} aria-label="Enable laser" onCheckedChange={onChange} />);
    const control = screen.getByRole('switch', { name: 'Enable laser' });
    expect(container.querySelector('label')).toBeNull();
    expect(control.getAttribute('aria-labelledby')).toBeNull();
    fireEvent.click(control);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('Slider', () => {
  it('labels the thumb, formats values, and handles keyboard changes', () => {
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
    expect(slider.getAttribute('aria-valuenow')).toBe('5');
    expect(slider.getAttribute('aria-valuemin')).toBe('1');
    expect(slider.getAttribute('aria-valuemax')).toBe('20');
    expect(screen.getByText('5×')).toBeTruthy();

    slider.focus();
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith(5.5);
    expect(onChangeEnd).toHaveBeenCalledWith(5.5);
  });

  it('falls back to minValue when given a non-finite value and ignores changes when disabled', () => {
    const onChange = vi.fn();
    render(<Slider label="Feed override %" minValue={10} maxValue={200} value={Number.NaN} isDisabled onChange={onChange} />);

    const slider = screen.getByRole('slider', { name: 'Feed override %' });
    expect(slider.getAttribute('aria-valuenow')).toBe('10');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('forwards aria-describedby and aria-invalid from FormControl to the slider thumb', async () => {
    let setInvalid!: () => void;
    function FormSliderHarness() {
      const form = useForm({ defaultValues: { margin: 20 } });
      setInvalid = () => form.setError('margin', { message: 'Margin too high' });
      return (
        <Form {...form}>
          <FormField
            control={form.control}
            name="margin"
            render={({ field }) => (
              <FormItem>
                <FormControl>
                  <Slider label="Background Mask Margin" value={field.value} onChange={field.onChange} minValue={0} maxValue={75} />
                </FormControl>
                <FormDescription>Margin around mask.</FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        </Form>
      );
    }

    render(<FormSliderHarness />);
    const slider = screen.getByRole('slider', { name: 'Background Mask Margin' });
    const description = screen.getByText('Margin around mask.');
    expect(slider.getAttribute('aria-describedby')).toBe(description.id);
    expect(slider.getAttribute('aria-invalid')).toBe('false');

    act(() => setInvalid());
    const message = await screen.findByText('Margin too high');
    expect(slider.getAttribute('aria-invalid')).toBe('true');
    expect(slider.getAttribute('aria-describedby')).toBe(`${description.id} ${message.id}`);
  });
});

describe('NumberInput', () => {
  it('supports zero, clearing to undefined, unit suffix, and blur clamping', () => {
    const spy = vi.fn();
    function Controlled() {
      const [val, setVal] = useState<number | undefined>(0.5);
      return (
        <NumberInput
          label="alpha"
          unit="mm"
          min={0}
          max={1}
          step={0.05}
          value={val}
          onValueChange={next => {
            spy(next);
            setVal(next);
          }}
        />
      );
    }

    render(<Controlled />);
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'alpha' });
    expect(input.value).toBe('0.5');
    expect(screen.getByText('mm')).toBeTruthy();

    fireEvent.change(input, { target: { value: '0' } });
    expect(spy).toHaveBeenLastCalledWith(0);
    expect(input.value).toBe('0');

    fireEvent.change(input, { target: { value: '' } });
    expect(spy).toHaveBeenLastCalledWith(undefined);
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '5' } });
    // Out-of-range drafts are not emitted until committed on blur/Enter.
    expect(spy).toHaveBeenLastCalledWith(undefined);
    fireEvent.blur(input);
    expect(spy).toHaveBeenLastCalledWith(1);
    expect(input.value).toBe('1');
  });

  it('submits arbitrary fractional values (e.g. 3.175 mm) inside a form without step validation errors', () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    function FormHarness() {
      const [val, setVal] = useState<number | undefined>(6);
      return (
        <form onSubmit={onSubmit}>
          <NumberInput
            label="Tool Diameter"
            unit="mm"
            min={0}
            step={0.1}
            value={val}
            onValueChange={next => next !== undefined && next > 0 && setVal(next)}
          />
          <button type="submit">OK</button>
        </form>
      );
    }

    render(<FormHarness />);
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Tool Diameter' });
    // Clearing when parent ignores undefined still allows typing a new number.
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: '3.175' } });
    expect(input.value).toBe('3.175');
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('3.175');
  });

  it('does not emit negative values below min while typing, supports keyboard stepping, and syncs external resets', () => {
    const spy = vi.fn();
    function Harness() {
      const [val, setVal] = useState<number | undefined>(12);
      return (
        <>
          <NumberInput
            label="Stock Height"
            unit="mm"
            min={0}
            max={50}
            step={0.1}
            value={val}
            onValueChange={next => {
              spy(next);
              if (next !== undefined) setVal(next);
            }}
          />
          <button type="button" onClick={() => setVal(20)}>
            Reset
          </button>
        </>
      );
    }

    render(<Harness />);
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Stock Height' });

    fireEvent.change(input, { target: { value: '-5' } });
    expect(spy).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(spy).toHaveBeenLastCalledWith(0);
    expect(input.value).toBe('0');

    fireEvent.change(input, { target: { value: '3,175' } });
    expect(spy).toHaveBeenLastCalledWith(3.175);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(spy).toHaveBeenLastCalledWith(3.275);
    expect(input.value).toBe('3.275');

    fireEvent.keyDown(input, { key: 'End' });
    expect(spy).toHaveBeenLastCalledWith(50);

    fireEvent.keyDown(input, { key: 'Home' });
    expect(spy).toHaveBeenLastCalledWith(0);

    // Start typing a draft, then trigger an external value update.
    fireEvent.change(input, { target: { value: '1.' } });
    expect(input.value).toBe('1.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(input.value).toBe('20');
  });

  it('normalizes NaN and ±Infinity without looping, exposes aria-valuetext with unit, and avoids redundant onValueChange calls', () => {
    const spy = vi.fn();
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const view = render(<NumberInput label="Depth" unit="mm" value={nonFinite} onValueChange={spy} />);
      const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Depth' });
      expect(input.value).toBe('');
      expect(input.getAttribute('aria-valuenow')).toBeNull();
      expect(input.getAttribute('aria-valuetext')).toBeNull();
      view.unmount();
    }

    function Controlled() {
      const [val, setVal] = useState<number | undefined>(12);
      return (
        <NumberInput
          label="Depth"
          unit="mm"
          min={0}
          max={50}
          value={val}
          onValueChange={next => {
            spy(next);
            setVal(next);
          }}
        />
      );
    }

    const view = render(<Controlled />);
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Depth' });
    expect(input.getAttribute('aria-valuenow')).toBe('12');
    expect(input.getAttribute('aria-valuetext')).toBe('12 mm');

    // Intermediate drafts with the same numeric value must not emit redundant onValueChange calls.
    fireEvent.change(input, { target: { value: '12.' } });
    fireEvent.change(input, { target: { value: '12.0' } });
    fireEvent.change(input, { target: { value: '12.00' } });
    expect(spy).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '' } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith(undefined);
    expect(input.getAttribute('aria-valuetext')).toBeNull();

    // Whitespace while already undefined must not emit undefined again.
    fireEvent.change(input, { target: { value: '   ' } });
    expect(spy).toHaveBeenCalledTimes(1);
    view.unmount();

    // Without a unit, aria-valuetext is omitted.
    render(<NumberInput label="Count" value={4} onValueChange={spy} />);
    const countInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    expect(countInput.getAttribute('aria-valuenow')).toBe('4');
    expect(countInput.getAttribute('aria-valuetext')).toBeNull();
  });
});

import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@wbcnc/ui/components/alert-dialog';
import { DarkScope } from '@wbcnc/ui/components/dark-scope';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@wbcnc/ui/components/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@wbcnc/ui/components/sheet';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

function Menu() {
  return (
    <DropdownMenu open>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent data-testid="menu">
        <DropdownMenuItem>Item</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SampleDialog() {
  return (
    <Dialog open>
      <DialogContent data-testid="dialog">
        <DialogTitle>Settings</DialogTitle>
        <DialogDescription>Adjust values.</DialogDescription>
      </DialogContent>
    </Dialog>
  );
}

function SampleAlertDialog() {
  return (
    <AlertDialog open>
      <AlertDialogContent data-testid="alert-dialog">
        <AlertDialogTitle>Confirm</AlertDialogTitle>
        <AlertDialogDescription>Are you sure?</AlertDialogDescription>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SampleSheet() {
  return (
    <Sheet open>
      <SheetContent data-testid="sheet">
        <SheetTitle>Drawer</SheetTitle>
        <SheetDescription>Side panel.</SheetDescription>
      </SheetContent>
    </Sheet>
  );
}

describe('DarkScope', () => {
  afterEach(cleanup);

  it('makes a menu opened from a dark part of the page dark, though it renders outside it', async () => {
    render(
      <DarkScope>
        <div className="dark">
          <Menu />
        </div>
      </DarkScope>
    );
    const menu = await screen.findByTestId('menu');
    expect(menu.closest('.dark')).toBe(menu);
  });

  it('leaves menus elsewhere in the page theme', async () => {
    render(<Menu />);
    expect((await screen.findByTestId('menu')).closest('.dark')).toBeNull();
  });

  it('makes a dialog opened inside DarkScope dark, and leaves dialogs elsewhere in the page theme', async () => {
    const view = render(
      <DarkScope>
        <div className="dark">
          <SampleDialog />
        </div>
      </DarkScope>
    );
    const darkDialog = await screen.findByTestId('dialog');
    expect(darkDialog.closest('.dark')).toBe(darkDialog);
    view.unmount();

    render(<SampleDialog />);
    expect((await screen.findByTestId('dialog')).closest('.dark')).toBeNull();
  });

  it('makes an AlertDialog opened inside DarkScope dark, and leaves AlertDialogs elsewhere in the page theme', async () => {
    const view = render(
      <DarkScope>
        <div className="dark">
          <SampleAlertDialog />
        </div>
      </DarkScope>
    );
    const darkAlert = await screen.findByTestId('alert-dialog');
    expect(darkAlert.closest('.dark')).toBe(darkAlert);
    expect(darkAlert.classList.contains('scheme-dark')).toBe(true);
    view.unmount();

    render(<SampleAlertDialog />);
    expect((await screen.findByTestId('alert-dialog')).closest('.dark')).toBeNull();
  });

  it('makes a Sheet opened inside DarkScope dark, and leaves Sheets elsewhere in the page theme', async () => {
    const view = render(
      <DarkScope>
        <div className="dark">
          <SampleSheet />
        </div>
      </DarkScope>
    );
    const darkSheet = await screen.findByTestId('sheet');
    expect(darkSheet.closest('.dark')).toBe(darkSheet);
    expect(darkSheet.classList.contains('scheme-dark')).toBe(true);
    view.unmount();

    render(<SampleSheet />);
    expect((await screen.findByTestId('sheet')).closest('.dark')).toBeNull();
  });
});

import { CamNcLogoIcon } from '@/components/CamNcLogo';
import { AppSidebar } from '@/components/app-sidebar';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { SignedIn, SignedOut, SignInButton, UserButton } from '@clerk/clerk-react';
import { Link, useLocation } from '@tanstack/react-router';
import { useSidebar } from '@wbcnc/ui/components/sidebar';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronsLeft, FolderOpen, LogIn, Menu, type LucideIcon } from 'lucide-react';
import { useLayoutEffect, type ComponentProps } from 'react';
import { useAppRail } from './appRailStore';
import { StepControl } from './StepControl';
import { useRoomForFullPanel } from './useRoomForFullPanel';
import { useAppSteps, type AppStep } from './useAppSteps';

const kRailItem =
  'group flex h-14 w-16 flex-col items-center justify-center gap-1 rounded-xl text-[11px] font-medium leading-tight transition-colors [&_svg]:size-[18px]';
const kRailIndicator =
  'flex h-8 w-14 max-w-[calc(100%-8px)] items-center justify-center rounded-full transition-[background-color,color] duration-200 ease-[cubic-bezier(0.2,0,0,1)]';
const kRailOther = 'text-on-surface-variant hover:text-on-surface';

function isDarkCanvasRoute(pathname: string) {
  return pathname.startsWith('/start') || pathname.startsWith('/visualize');
}

function RailButton({
  icon: Icon,
  label,
  active = false,
  ...props
}: { icon: LucideIcon; label: string; active?: boolean } & ComponentProps<'button'>) {
  return (
    <button type="button" className={cn(kRailItem, active ? 'text-on-surface font-semibold' : kRailOther)} {...props}>
      <span className={cn(kRailIndicator, active ? 'bg-secondary-container text-on-secondary-container' : 'group-hover:bg-on-surface/8')}>
        <Icon aria-hidden />
      </span>
      {label}
    </button>
  );
}

function RailStep({ step, className }: { step: AppStep; className?: string }) {
  const Icon = step.icon;
  return (
    <StepControl
      step={step}
      className={cn(
        kRailItem,
        step.current ? 'text-on-surface font-semibold' : kRailOther,
        step.disabled && 'cursor-not-allowed opacity-38 hover:text-on-surface-variant',
        className
      )}>
      <span
        className={cn(
          kRailIndicator,
          step.current ? 'bg-secondary-container text-on-secondary-container' : !step.disabled && 'group-hover:bg-on-surface/8'
        )}>
        <Icon aria-hidden />
      </span>
      {step.label}
    </StepControl>
  );
}

function RailAccount() {
  // The demo has no sign-in, and the desktop app has no Clerk: it keeps its settings on this computer.
  if (isDesktopApp() || isDemoMode()) return null;
  return (
    <div className="flex h-10 items-center justify-center">
      <SignedIn>
        <UserButton appearance={{ elements: { userButtonAvatarBox: { height: '1.5rem', width: '1.5rem' } } }} />
      </SignedIn>
      <SignedOut>
        <SignInButton mode="modal" forceRedirectUrl="/">
          <RailButton icon={LogIn} label="Sign in" />
        </SignInButton>
      </SignedOut>
    </div>
  );
}

/**
 * The app's navigation, always there: a Material 3 Navigation Rail on the left (full drawer, icons or hidden, see
 * `appRailStore`) and a Navigation Bar at the bottom of a phone.
 */
export function AppRail() {
  const { steps } = useAppSteps();
  const { toggleSidebar, openMobile } = useSidebar();
  const pathname = useLocation({ select: l => l.pathname });
  const darkCanvas = isDarkCanvasRoute(pathname);
  const rail = useAppRail(s => s.rail);
  const setRail = useAppRail(s => s.setRail);
  const roomForFull = useRoomForFullPanel();
  const shown = rail === 'full' && !roomForFull ? 'icons' : rail;
  const projectsActive = pathname === '/cam' || pathname === '/cam/';
  const onStepRoute = steps.some(s => s.current);
  const desktopMenuActive = openMobile || (!onStepRoute && !projectsActive);
  const mobileMenuActive = openMobile || !onStepRoute;
  // For what's fixed at the page's lower left, like the demo bar, to stay clear of the panel.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--app-rail', { full: '14.5rem', icons: '5rem', hidden: '0rem' }[shown]);
  }, [shown]);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark-canvas-init', darkCanvas);
    return () => document.documentElement.classList.remove('dark-canvas-init');
  }, [darkCanvas]);
  return (
    <>
      {shown === 'full' && (
        <AppSidebar
          pinned
          collapsible="none"
          className="sticky top-0 hidden h-dvh w-58 shrink-0 border-r border-outline-variant/60 md:flex"
        />
      )}
      {shown === 'icons' && (
        <nav
          aria-label="Steps and app menu"
          className={cn(
            'sticky top-0 hidden h-dvh w-20 shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-r border-outline-variant/60 bg-surface-container px-2 py-3 text-on-surface md:flex',
            darkCanvas && 'dark scheme-dark'
          )}>
          <Link
            to="/visualize/2DView"
            aria-label="camNC"
            className="mb-1 flex size-11 items-center justify-center rounded-[16px] transition-colors hover:bg-on-surface/8">
            <CamNcLogoIcon className="size-8" />
          </Link>
          <Link
            to="/cam"
            className={cn(kRailItem, projectsActive ? 'text-on-surface font-semibold' : kRailOther)}
            activeOptions={{ exact: true }}
            activeProps={{ className: 'text-on-surface font-semibold' }}>
            <span
              className={cn(
                kRailIndicator,
                projectsActive ? 'bg-secondary-container text-on-secondary-container' : 'group-hover:bg-on-surface/8'
              )}>
              <FolderOpen aria-hidden />
            </span>
            Projects
          </Link>
          <span className="my-1 h-px w-10 shrink-0 bg-outline-variant/70" />
          {steps.map(step => (
            <RailStep key={step.key} step={step} />
          ))}
          <span className="grow" />
          <RailButton icon={Menu} label="Menu" active={desktopMenuActive} aria-expanded={openMobile} onClick={toggleSidebar} />
          <RailButton icon={ChevronsLeft} label="Hide" onClick={() => setRail('hidden')} />
          <RailAccount />
        </nav>
      )}
      <nav
        aria-label="Steps"
        className={cn(
          'fixed inset-x-0 bottom-0 z-40 flex h-14 border-t border-outline-variant/60 bg-surface-container text-on-surface md:hidden',
          darkCanvas && 'dark scheme-dark'
        )}>
        {steps.map(step => (
          <RailStep key={step.key} step={step} className="h-full w-auto flex-1 gap-0.5 rounded-none" />
        ))}
        <button
          type="button"
          aria-expanded={openMobile}
          onClick={toggleSidebar}
          className={cn(
            kRailItem,
            mobileMenuActive ? 'text-on-surface font-semibold' : kRailOther,
            'h-full w-auto flex-1 gap-0.5 rounded-none'
          )}>
          <span
            className={cn(
              kRailIndicator,
              mobileMenuActive ? 'bg-secondary-container text-on-secondary-container' : 'group-hover:bg-on-surface/8'
            )}>
            <Menu aria-hidden />
          </span>
          Menu
        </button>
      </nav>
    </>
  );
}

/** In the top bar while the panel is hidden: where you are, and the way to everything else. Not on a phone, which has tabs. */
export function HiddenRailButton({ className }: { className?: string }) {
  const { current } = useAppSteps();
  const { toggleSidebar } = useSidebar();
  return (
    <button
      type="button"
      onClick={toggleSidebar}
      aria-label={current ? `Open the menu, current step ${current.label}` : 'Open the menu'}
      className={cn(
        'hidden h-8 shrink-0 items-center gap-1.5 rounded-full bg-secondary-container px-3.5 text-sm font-medium text-on-secondary-container transition-colors hover:shadow-elevation-1 md:inline-flex [&_svg]:size-4',
        className
      )}>
      <Menu aria-hidden />
      {current?.label}
    </button>
  );
}

import { ThemeProvider, useTheme } from '@wbcnc/ui/components/theme-provider';
import { cn } from '@wbcnc/ui/lib/utils';
import { useLayoutEffect, type ReactNode } from 'react';

/**
 * The CAM pages follow the system's light or dark scheme (or a theme picked with `ThemeProvider`): while one is open,
 * the `dark` class sits on the root element like `ThemeProvider` puts it, so every `dark:` variant, the theme tokens
 * and the portaled menus and tooltips turn dark too. Leaving the CAM pages puts the root back as it was.
 */
function useCamColorScheme() {
  const { theme } = useTheme();
  useLayoutEffect(() => {
    const root = document.documentElement;
    const hadDark = root.classList.contains('dark');
    const hadLight = root.classList.contains('light');
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && media.matches);
      root.classList.toggle('dark', dark);
      root.classList.toggle('light', !dark);
    };
    apply();
    media.addEventListener('change', apply);
    return () => {
      media.removeEventListener('change', apply);
      root.classList.toggle('dark', hadDark);
      root.classList.toggle('light', hadLight);
    };
  }, [theme]);
}

function CamPageInner({ className, children }: { className?: string; children: ReactNode }) {
  useCamColorScheme();
  return <div className={cn('cam-page flex w-full min-w-0 flex-col bg-background text-foreground', className)}>{children}</div>;
}

/**
 * A CAM page: full height, in the system's color scheme, with the CAM contrast tweaks (`.cam-page` in style.css:
 * a darker violet under white text, darker grey meta text on light backgrounds).
 */
export function CamPage({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <ThemeProvider defaultTheme="system">
      <CamPageInner className={className}>{children}</CamPageInner>
    </ThemeProvider>
  );
}

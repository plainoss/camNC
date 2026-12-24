/* eslint-disable react-refresh/only-export-components -- Router factory and default fallback component live together. */
// src/router.tsx
import { createRouter as createTanStackRouter, Link, Navigate, useLocation } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { DefaultLoadingOverlay } from './components/DefaultLoadingOverlay';
import { trackAppState } from './lib/settled';

function DefaultNotFound() {
  const pathname = useLocation({ select: l => l.pathname });
  if (pathname === '/setup/index' || pathname === '/setup/index/') {
    return <Navigate to="/setup" replace />;
  }
  return (
    <div className="flex min-h-app w-full items-center justify-center bg-surface p-6">
      <Card className="w-full max-w-md rounded-[20px]">
        <CardHeader>
          <CardTitle>Page not found</CardTitle>
          <CardDescription>The page you opened doesn&apos;t exist or may have moved.</CardDescription>
        </CardHeader>
        <CardContent className="text-sm text-on-surface-variant">
          Head back to your machine workspace or open your saved CAM projects.
        </CardContent>
        <CardFooter className="flex-wrap gap-2">
          <Button asChild>
            <Link to="/visualize/2DView">Machine</Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/cam">Projects</Link>
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

export function createRouter() {
  //  const router = routerWithQueryClient(
  const queryClient = new QueryClient();
  const router = createTanStackRouter({
    routeTree,
    // defaultPreload: 'intent',
    scrollRestoration: true,
    defaultPreloadStaleTime: 0, // Let React Query handle all caching, see https://tanstack.com/router/latest/docs/framework/react/guide/data-loading
    defaultPendingComponent: DefaultLoadingOverlay,
    defaultErrorComponent: err => <p>{err.error.stack}</p>,
    defaultNotFoundComponent: DefaultNotFound,
    context: { queryClient },
    // Optionally, we can use `Wrap` to wrap our router in the loader client provider
    Wrap: ({ children }) => {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    },
  });
  //   queryClient
  // );
  // @snippet end example
  trackAppState(router, queryClient);

  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createRouter>;
  }
}

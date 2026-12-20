import type { Express, RequestHandler } from 'express';

interface RouteLayer {
  rawPath?: string;
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
    stack: Array<{ handle: RequestHandler }>;
  };
  handle?: RequestHandler & { stack?: RouteLayer[] };
}

export interface InventoriedRoute {
  method: string;
  path: string;
  handlers: RequestHandler[];
}

function joinPaths(prefix: string, path: string): string {
  const joined = `${prefix}${path}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
}

/** Recursively enumerates actual Express routes, including nested routers. */
export function listRoutes(app: Express): InventoriedRoute[] {
  const router =
    (app as unknown as { router?: { stack?: RouteLayer[] }; _router?: { stack?: RouteLayer[] } })
      .router ?? (app as unknown as { _router?: { stack?: RouteLayer[] } })._router;
  if (router?.stack === undefined) throw new Error('Express router stack is unavailable');
  const routes: InventoriedRoute[] = [];
  const visit = (stack: RouteLayer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route !== undefined) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const path of paths) {
          for (const [method, enabled] of Object.entries(layer.route.methods)) {
            if (!enabled || method.startsWith('_')) continue;
            routes.push({
              method: method.toUpperCase(),
              path: joinPaths(prefix, path),
              handlers: layer.route?.stack.map((entry) => entry.handle) ?? [],
            });
          }
        }
        continue;
      }
      if (layer.handle?.stack !== undefined) {
        const mount = layer.rawPath === undefined || layer.rawPath === '/' ? '' : layer.rawPath;
        visit(layer.handle.stack, joinPaths(prefix, mount));
      }
    }
  };
  visit(router.stack, '');
  return routes;
}

export function routeKey(route: Pick<InventoriedRoute, 'method' | 'path'>): string {
  return `${route.method} ${route.path}`;
}

export function concreteRoutePath(path: string): string {
  return path.replace(/:[A-Za-z0-9_]+/g, '00000000-0000-0000-0000-000000000000');
}

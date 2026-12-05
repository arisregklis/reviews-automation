import type { Env } from './env';
import type { PageContext } from './views/layout';

export type AppEnv = {
  Bindings: Env;
  Variables: {
    staffEmail: string;
    csrfToken: string;
    page: PageContext;
  };
};

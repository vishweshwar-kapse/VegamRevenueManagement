import { Grid } from 'antd';

/** Width for form drawers: full screen on phones, one shared width elsewhere. */
export const FORM_DRAWER_WIDTH = 560;

export function useFormDrawerWidth(): number | string {
  const screens = Grid.useBreakpoint();
  return screens.md === false ? '100%' : FORM_DRAWER_WIDTH;
}

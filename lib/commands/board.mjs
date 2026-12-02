import { collectBoard, formatBoard } from '../board.mjs';

/** `ag board [projeto]`: the captain's view of the portfolio, or of one project. */
export async function showBoard({ args, home, projects, herdr, log }) {
  log(formatBoard(collectBoard({ projects, home, herdr }), { project: args[0] }));
  return 0;
}

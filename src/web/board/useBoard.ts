import { useEffect, useState } from 'react';
import type { BoardController, BoardState } from './controller';

/** Подписка React на независимый от фреймворка контроллер доски. */
export function useBoardState(controller: BoardController): BoardState {
  const [state, setState] = useState<BoardState>(() => controller.getState());
  useEffect(() => {
    setState(controller.getState());
    return controller.subscribe(setState);
  }, [controller]);
  return state;
}

export interface Todo {
  seq: number;
  text: string;
  done: boolean;
}

export interface SessionSummary {
  session: string;
  name?: string;
  total: number;
  done: number;
  current: boolean;
}

export interface SessionGroup {
  session: string;
  name?: string;
  current: boolean;
  todos: Todo[];
}

/** What the `list` op returns: the open todos, and how many completed todos it leaves out. */
export interface OpenTodos {
  todos: Todo[];
  done: number;
}

/** One session in a `view` result: its open todos, and how many completed todos it leaves out. */
export interface OpenGroup extends SessionGroup {
  done: number;
}

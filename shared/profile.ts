// What Max knows about one user, as the relay stores it and the apps list it.

export type ProfileKind = "name" | "place" | "person" | "preference" | "fact";

export type ProfileSource = "said" | "learned";

export type ProfileItem = {
  /** Random and stable: the apps delete an item by it. */
  id: string;
  kind: ProfileKind;
  /** A place: "home", "work" or the name the user gave it. A person: the relation or name. A preference: its topic. */
  label?: string;
  /** A name: what to call the user. A place: the address as said. Otherwise the text. */
  value: string;
  /** The user's own words this came from. */
  said: string;
  at: number;
  /** `said`: matched a clear statement. `learned`: picked out by a model after the conversation. */
  source: ProfileSource;
};

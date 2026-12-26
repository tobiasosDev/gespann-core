import { parseRecipe, type RecipeError } from "../../src/verify/recipe.ts";

export function recipeProblems(text: string): string[] {
  try {
    parseRecipe(text);
  } catch (err) {
    return (err as RecipeError).problems;
  }
  return [];
}

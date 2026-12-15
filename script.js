console.log("Welcome to Mochi Store!");

document.addEventListener("DOMContentLoaded", () => {
  const shopButton = document.querySelector(".shop-button");

  if (shopButton) {
    shopButton.addEventListener("click", () => {
      document.querySelector("#shop").scrollIntoView({
        behavior: "smooth"
      });
    });
  }
});

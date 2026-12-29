const $ = (selector) => document.querySelector(selector);
const products = new Map();
let cart = loadCart();
let activeCategory = "All";
let checkoutSettings = null;
let csrfToken = null;
let managerProducts = [];
let toastTimer;

function loadCart() {
  try {
    const stored = JSON.parse(localStorage.getItem("mochi-cart") || "[]");
    return Array.isArray(stored)
      ? stored.filter((item) => item && /^[\da-f-]{36}$/i.test(item.id) && Number.isSafeInteger(item.qty) && item.qty > 0 && item.qty <= 10)
      : [];
  } catch {
    return [];
  }
}

function money(paise) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(paise / 100);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

async function request(path, { method = "GET", body, auth = false } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The server returned an unexpected response. Please try again.");
  }
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result;
}

function saveCart() {
  localStorage.setItem("mochi-cart", JSON.stringify(cart));
  renderCart();
}

function renderCategories() {
  const container = $("#categories");
  container.replaceChildren();
  const values = ["All", ...new Set([...products.values()].map((product) => product.category))];
  if (!products.size) return;
  for (const category of values) {
    const button = element("button", `chip${activeCategory === category ? " active" : ""}`, category);
    button.type = "button";
    button.setAttribute("aria-pressed", String(activeCategory === category));
    button.addEventListener("click", () => {
      activeCategory = category;
      renderCategories();
      renderProducts();
    });
    container.append(button);
  }
}

function renderProducts() {
  const container = $("#products");
  const status = $("#shop-status");
  container.replaceChildren();
  const visible = [...products.values()].filter((product) => activeCategory === "All" || product.category === activeCategory);
  if (!products.size) {
    status.textContent = "We’re getting our first real products ready. Check back soon.";
    status.hidden = false;
    return;
  }
  status.hidden = true;
  for (const product of visible) {
    const card = element("article", "product");
    const image = element("img", "product-photo");
    image.src = product.photoUrl;
    image.alt = product.name;
    image.loading = "lazy";
    const info = element("div", "product-info");
    info.append(element("span", "product-category", product.category));
    info.append(element("h3", "", product.name));
    info.append(element("p", "", product.description));
    info.append(element("p", "delivery-note", product.deliveryInfo));
    const row = element("div", "price-row");
    row.append(element("span", "price", money(product.pricePaise)));
    const button = element("button", "add", product.stock ? "Add to bag" : "Out of stock");
    button.type = "button";
    button.disabled = product.stock < 1;
    button.addEventListener("click", () => addToCart(product.id));
    row.append(button);
    info.append(row);
    card.append(image, info);
    container.append(card);
  }
  if (!visible.length) {
    status.textContent = "There are no products in this category yet.";
    status.hidden = false;
  }
}

function addToCart(id) {
  const product = products.get(id);
  if (!product || product.stock < 1) return;
  const item = cart.find((entry) => entry.id === id);
  if (item && item.qty >= Math.min(product.stock, 10)) {
    showToast("That’s the available quantity for this item.");
    return;
  }
  if (item) item.qty += 1;
  else cart.push({ id, qty: 1 });
  saveCart();
  showToast(`${product.name} added to your bag.`);
}

function changeQuantity(id, amount) {
  const item = cart.find((entry) => entry.id === id);
  const product = products.get(id);
  if (!item) return;
  const next = item.qty + amount;
  if (next < 1) cart = cart.filter((entry) => entry.id !== id);
  else if (!product || next > Math.min(product.stock, 10)) showToast("That’s the available quantity for this item.");
  else item.qty = next;
  saveCart();
}

function renderCart() {
  const count = cart.reduce((sum, item) => sum + item.qty, 0);
  $("#cart-count").textContent = String(count);
  const container = $("#cart-items");
  container.replaceChildren();
  const availableItems = cart.filter((item) => products.has(item.id));
  if (!availableItems.length) {
    container.append(element("p", "empty", "Your bag is ready for something lovely. Products added by the shop will appear here."));
  }
  let subtotal = 0;
  for (const item of availableItems) {
    const product = products.get(item.id);
    subtotal += product.pricePaise * item.qty;
    const line = element("div", "cart-line");
    const details = element("div");
    details.append(element("strong", "", product.name));
    details.append(element("small", "", `${money(product.pricePaise)} each`));
    const quantity = element("div", "qty");
    const removeOne = element("button", "", "−");
    removeOne.type = "button";
    removeOne.setAttribute("aria-label", `Remove one ${product.name}`);
    removeOne.addEventListener("click", () => changeQuantity(item.id, -1));
    const current = element("span", "", String(item.qty));
    const addOne = element("button", "", "+");
    addOne.type = "button";
    addOne.setAttribute("aria-label", `Add one ${product.name}`);
    addOne.addEventListener("click", () => changeQuantity(item.id, 1));
    quantity.append(removeOne, current, addOne);
    line.append(details, quantity);
    container.append(line);
  }
  $("#cart-total").textContent = money(subtotal);
  const checkoutButton = $("#checkout");
  checkoutButton.disabled = !availableItems.length || !checkoutSettings?.checkoutReady;
  const shippingLine = $("#shipping-total");
  shippingLine.hidden = checkoutSettings?.shippingFeePaise === null || checkoutSettings?.shippingFeePaise === undefined;
  if (!shippingLine.hidden) $("#shipping-fee").textContent = money(checkoutSettings.shippingFeePaise);
  $("#checkout-hint").textContent = checkoutSettings?.checkoutReady
    ? `Delivery fee: ${money(checkoutSettings.shippingFeePaise)}. Orders are manually dispatched through ${checkoutSettings.shippingProvider}; tracking is shared only after dispatch.`
    : "Checkout is not available yet. The shop must finish its payment, delivery and secure-storage setup. No payment will be taken.";
}

function showManager(authenticated) {
  $("#login-form").hidden = authenticated;
  $("#manager-dashboard").hidden = !authenticated;
}

async function loadManagerData() {
  const [loadedProducts, orders] = await Promise.all([
    request("/api/manager/products", { auth: true }),
    request("/api/manager/orders", { auth: true }),
  ]);
  managerProducts = loadedProducts;
  renderManagerProducts();
  renderManagerOrders(orders);
}

function renderManagerProducts() {
  const list = $("#manager-product-list");
  list.replaceChildren();
  if (!managerProducts.length) {
    list.append(element("p", "empty", "No products are published yet. Add a real product and its photograph above."));
    return;
  }
  for (const product of managerProducts) {
    const row = element("article", "manager-row");
    const summary = element("div");
    summary.append(element("strong", "", product.name));
    summary.append(element("p", "", `${money(product.pricePaise)} · ${product.stock} in stock · ${product.category}`));
    const actions = element("div", "manager-actions");
    const edit = element("button", "secondary", "Edit");
    edit.type = "button";
    edit.addEventListener("click", () => editProduct(product));
    const remove = element("button", "secondary", "Remove");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Remove ${product.name} from the shop?`)) return;
      try {
        await request(`/api/manager/products/${product.id}`, { method: "DELETE", auth: true });
        await refreshProducts();
        await loadManagerData();
        showToast("Product removed from the shop.");
      } catch (error) {
        showToast(error.message);
      }
    });
    actions.append(edit, remove);
    row.append(summary, actions);
    list.append(row);
  }
}

function editProduct(product) {
  const form = $("#product-form");
  form.elements.id.value = product.id;
  form.elements.name.value = product.name;
  form.elements.category.value = product.category;
  form.elements.description.value = product.description;
  form.elements.price.value = (product.pricePaise / 100).toFixed(2);
  form.elements.stock.value = String(product.stock);
  form.elements.deliveryInfo.value = product.deliveryInfo;
  form.elements.photo.required = false;
  $("#product-form-title").textContent = "Edit product details";
  $("#cancel-edit").hidden = false;
  form.scrollIntoView({ behavior: "smooth", block: "start" });
}

function resetProductForm() {
  const form = $("#product-form");
  form.reset();
  form.elements.id.value = "";
  form.elements.photo.required = true;
  $("#product-form-title").textContent = "Add a real product";
  $("#cancel-edit").hidden = true;
}

function renderManagerOrders(orders) {
  const list = $("#manager-order-list");
  list.replaceChildren();
  if (!orders.length) {
    list.append(element("p", "empty", "There are no orders yet."));
    return;
  }
  for (const order of orders) {
    const card = element("article", "order-row");
    card.append(element("strong", "", `${order.id} · ${order.status.replaceAll("_", " ")}`));
    if (order.status === "payment_review") {
      card.append(element("p", "payment-review", "Payment was captured after its stock reservation expired. Verify the payment and available stock in the Razorpay account before arranging fulfillment."));
    }
    card.append(element("p", "", `${new Date(order.createdAt).toLocaleString()} · Total ${money(order.totalPaise)} · ${order.shippingProvider}`));
    card.append(element("p", "", `${order.customerName} · ${order.customerEmail} · ${order.customerPhone}`));
    card.append(element("p", "", `${order.deliveryAddress}, ${order.postalCode}`));
    for (const item of order.items) card.append(element("p", "", `${item.quantity} × ${item.name} — ${money(item.unitPricePaise)}`));
    if (order.trackingNumber) card.append(element("p", "", `Tracking: ${order.trackingNumber}`));
    const actions = element("div", "manager-actions");
    if (order.status === "paid") {
      const processing = element("button", "secondary", "Mark processing");
      processing.type = "button";
      processing.addEventListener("click", () => updateOrder(order.id, { status: "processing" }));
      actions.append(processing);
    } else if (order.status === "processing") {
      const trackingNumber = document.createElement("input");
      trackingNumber.placeholder = "Actual carrier tracking number";
      trackingNumber.maxLength = 100;
      trackingNumber.setAttribute("aria-label", "Actual carrier tracking number");
      const trackingUrl = document.createElement("input");
      trackingUrl.placeholder = "HTTPS tracking link from carrier";
      trackingUrl.maxLength = 500;
      trackingUrl.setAttribute("aria-label", "HTTPS tracking link from carrier");
      const ship = element("button", "secondary", "Confirm actual dispatch");
      ship.type = "button";
      ship.addEventListener("click", () => updateOrder(order.id, {
        status: "shipped",
        trackingNumber: trackingNumber.value,
        trackingUrl: trackingUrl.value,
      }));
      actions.append(trackingNumber, trackingUrl, ship);
    } else if (order.status === "shipped") {
      const delivered = element("button", "secondary", "Confirm delivered");
      delivered.type = "button";
      delivered.addEventListener("click", () => updateOrder(order.id, { status: "delivered" }));
      actions.append(delivered);
    }
    card.append(actions);
    list.append(card);
  }
}

async function updateOrder(id, body) {
  try {
    await request(`/api/manager/orders/${id}`, { method: "PATCH", body, auth: true });
    await loadManagerData();
    showToast("Order status updated.");
  } catch (error) {
    showToast(error.message);
  }
}

async function refreshProducts() {
  const loaded = await request("/api/products");
  products.clear();
  for (const product of loaded) products.set(product.id, product);
  cart = cart.filter((item) => products.has(item.id));
  renderCategories();
  renderProducts();
  saveCart();
}

function toDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("The photograph could not be read."));
    reader.readAsDataURL(file);
  });
}

$("#open-cart").addEventListener("click", () => { $("#overlay").hidden = false; });
$("#close-cart").addEventListener("click", () => { $("#overlay").hidden = true; });
$("#overlay").addEventListener("click", (event) => {
  if (event.target === $("#overlay")) $("#overlay").hidden = true;
});

$("#checkout").addEventListener("click", () => {
  if (checkoutSettings?.checkoutReady) $("#checkout-dialog").showModal();
});
$("#close-checkout").addEventListener("click", () => $("#checkout-dialog").close());

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const passwordInput = event.currentTarget.elements.password;
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    const result = await request("/api/login", { method: "POST", body: { password: passwordInput.value } });
    csrfToken = result.csrfToken;
    passwordInput.value = "";
    showManager(true);
    await loadManagerData();
    showToast("Signed in to the store manager.");
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
  }
});

$("#logout").addEventListener("click", async () => {
  try {
    await request("/api/logout", { method: "POST", auth: true });
    csrfToken = null;
    showManager(false);
    showToast("Signed out.");
  } catch (error) {
    showToast(error.message);
  }
});

$("#cancel-edit").addEventListener("click", resetProductForm);
$("#product-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (!form.reportValidity()) return;
  submit.disabled = true;
  try {
    const photo = form.elements.photo.files[0];
    if (photo && photo.size > 5 * 1024 * 1024) throw new Error("Photograph must be no larger than 5 MB.");
    const body = {
      name: form.elements.name.value,
      category: form.elements.category.value,
      description: form.elements.description.value,
      price: form.elements.price.value,
      stock: form.elements.stock.value,
      deliveryInfo: form.elements.deliveryInfo.value,
      ...(photo ? { photoDataUrl: await toDataUrl(photo) } : {}),
    };
    const id = form.elements.id.value;
    await request(id ? `/api/manager/products/${id}` : "/api/manager/products", {
      method: id ? "PUT" : "POST",
      body,
      auth: true,
    });
    resetProductForm();
    await refreshProducts();
    await loadManagerData();
    showToast("Product saved and published.");
  } catch (error) {
    showToast(error.message);
  } finally {
    submit.disabled = false;
  }
});

$("#checkout-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const submit = $("#place-order");
  const message = $("#checkout-message");
  if (!window.Razorpay) {
    message.textContent = "The secure payment window did not load. Check your connection and try again; no order was placed.";
    return;
  }
  submit.disabled = true;
  message.textContent = "Preparing your secure order…";
  try {
    const values = new FormData(form);
    const order = await request("/api/checkout", {
      method: "POST",
      body: {
        name: values.get("name"),
        email: values.get("email"),
        phone: values.get("phone"),
        address: values.get("address"),
        postalCode: values.get("postalCode"),
        items: cart.map((item) => ({ id: item.id, quantity: item.qty })),
      },
    });
    const payment = new window.Razorpay({
      key: order.keyId,
      amount: order.amountPaise,
      currency: "INR",
      name: "Mochi Store",
      description: "Secure purchase",
      order_id: order.providerOrderId,
      prefill: order.customer,
      method: { upi: true, card: true, netbanking: true },
      handler: async (result) => {
        message.textContent = "Verifying payment securely with the payment provider…";
        try {
          const confirmation = await request("/api/payment/verify", {
            method: "POST",
            body: {
              orderId: order.id,
              accessToken: order.accessToken,
              razorpay_payment_id: result.razorpay_payment_id,
              razorpay_order_id: result.razorpay_order_id,
              razorpay_signature: result.razorpay_signature,
            },
          });
          cart = [];
          saveCart();
          $("#checkout-dialog").close();
          $("#overlay").hidden = true;
          const trackingForm = $("#tracking-form");
          trackingForm.elements.orderId.value = confirmation.id;
          trackingForm.elements.accessToken.value = order.accessToken;
          $("#tracking-result").hidden = false;
          const reviewMessage = confirmation.status === "payment_review"
            ? "Payment was captured but needs shop review before fulfillment."
            : `Your order is ${confirmation.status.replaceAll("_", " ")}.`;
          $("#tracking-result").textContent = `Payment verified. ${reviewMessage} Order ${confirmation.id}. Save the private access token in the tracking form to check the status later.`;
          trackingForm.scrollIntoView({ behavior: "smooth", block: "center" });
          showToast(confirmation.status === "payment_review"
            ? "Payment verified; the shop must review this order."
            : "Payment verified. Your order is confirmed.");
          await lookupOrder(confirmation.id, order.accessToken);
        } catch (error) {
          message.textContent = `${error.message} Your order has not been marked paid. Keep the order reference ${order.id} and contact the shop manager if your payment was debited.`;
          submit.disabled = false;
        }
      },
      modal: {
        ondismiss() {
          message.textContent = "Payment was not confirmed. No order is marked paid. You may try checkout again.";
          submit.disabled = false;
        },
      },
      theme: { color: "#a94f70" },
    });
    payment.on("payment.failed", (failure) => {
      message.textContent = failure.error?.description || "Payment was not confirmed. No order is marked paid.";
      submit.disabled = false;
    });
    message.textContent = "";
    payment.open();
  } catch (error) {
    message.textContent = error.message;
    submit.disabled = false;
  }
});

async function lookupOrder(id, token) {
  const result = $("#tracking-result");
  result.hidden = false;
  result.textContent = "Checking the latest order status…";
  try {
    const order = await request(`/api/orders/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: { accessToken: token },
    });
    result.replaceChildren(element("strong", "", `Order ${order.id}: ${order.status.replaceAll("_", " ")}`));
    result.append(element("p", "", `Last updated ${new Date(order.createdAt).toLocaleString()}. Total ${money(order.totalPaise)}.`));
    if (order.trackingNumber && order.trackingUrl) {
      result.append(element("p", "", `Carrier reference: ${order.trackingNumber}`));
      const link = element("a", "", "Open carrier tracking");
      link.href = order.trackingUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      result.append(link);
    } else if (order.status === "processing") {
      result.append(element("p", "", "The shop is preparing your order. A carrier reference will appear after actual dispatch."));
    }
  } catch (error) {
    result.textContent = error.message;
  }
}

$("#tracking-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  await lookupOrder(form.elements.orderId.value.trim(), form.elements.accessToken.value.trim());
});

async function start() {
  renderCart();
  showManager(false);
  try {
    const [settings] = await Promise.all([
      request("/api/settings"),
      refreshProducts(),
    ]);
    checkoutSettings = settings;
    renderCart();
    const session = await request("/api/session");
    if (session.authenticated) {
      csrfToken = session.csrfToken;
      showManager(true);
      await loadManagerData();
    }
  } catch (error) {
    const status = $("#shop-status");
    status.textContent = `We couldn’t load the shop right now. ${error.message}`;
    status.classList.add("error");
    status.hidden = false;
  }
}

start();

(async () => {
  const status = document.getElementById("status");
  const link = document.getElementById("open");
  try {
    await magpie.ready;
    const options = (await magpie.options.get()) ?? {};
    const port = Number(options.port) || 3478;
    const target = `http://127.0.0.1:${port}/`;
    link.href = target;
    status.textContent = "Opening the board…";
    location.replace(target);
  } catch (error) {
    status.textContent = `Could not open the board: ${error}`;
  }
})();

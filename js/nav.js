// Scrollspy for the start page
(function () {
    const links = Array.from(document.querySelectorAll('.nav-links a'))
        .filter(link => link.hash && document.getElementById(link.hash.slice(1)));

    const sections = links
        .map(link => document.getElementById(link.hash.slice(1)))
        .sort((a, b) => a.offsetTop - b.offsetTop);

    const header = document.querySelector('.main-header');
    let ticking = false;
    let clickedId = null; // set when a nav link is clicked
    let clickTimer = null;

    function setActive(id) {
        links.forEach(link => {
            const isActive = link.hash === '#' + id;
            link.classList.toggle('is-active', isActive);
            if (isActive) {
                link.setAttribute('aria-current', 'true');
            } else {
                link.removeAttribute('aria-current');
            }
        });
    }

    function update() {
        ticking = false;

        // keep the clicked link active, short sections at the bottom never reach the line
        if (clickedId) {
            setActive(clickedId);
            return;
        }

        // 30% down from the header
        const line = window.scrollY + header.offsetHeight + window.innerHeight * 0.3;
        let current = null;
        for (const section of sections) {
            if (section.offsetTop <= line) {
                current = section.id;
            }
        }

        setActive(current);
    }

    // release the clicked link on the next real scroll
    links.forEach(link => {
        link.addEventListener('click', () => {
            clickedId = link.hash.slice(1);
            setActive(clickedId);
            clearTimeout(clickTimer);
            clickTimer = setTimeout(() => {
                const release = () => {
                    clickedId = null;
                    update();
                };
                ['wheel', 'touchmove', 'keydown'].forEach(type =>
                    window.addEventListener(type, release, { once: true, passive: true }));
            }, 600);
        });
    });

    window.addEventListener('scroll', () => {
        if (!ticking) {
            ticking = true;
            window.requestAnimationFrame(update);
        }
    }, { passive: true });
    window.addEventListener('resize', update);
    update();
})();
